import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./db.js',()=>({pool:{connect:vi.fn(),query:vi.fn(async()=>({rows:[]}))}}));
vi.mock('./mailPrefetchSettings.js',()=>({readMailPrefetchLimit:vi.fn(async()=>25)}));
vi.mock('./providerAuthService.js',()=>({googleConfigFromEnv:()=>({}),microsoftConfigFromEnv:()=>({})}));
vi.mock('./providers/google/gmailMailBody.js',()=>({
  fetchGmailMessageContent:vi.fn(),collectGmailInlineImages:vi.fn(),embedGmailInlineImages:vi.fn(),localAttachmentsForGmail:vi.fn(()=>[]),
}));
vi.mock('./providers/microsoft/graphMailBody.js',()=>({fetchGraphMessageBody:vi.fn()}));
vi.mock('./providers/microsoft/graphMessageIdType.js',()=>({immutableIdsEnabled:vi.fn(async()=>true)}));
import { pool } from './db.js';
import { fetchGmailMessageContent, collectGmailInlineImages } from './providers/google/gmailMailBody.js';
import { fetchGraphMessageBody } from './providers/microsoft/graphMailBody.js';
import { immutableIdsEnabled } from './providers/microsoft/graphMessageIdType.js';
import { bodyPrefetchEnabled, prefetchRetrySeconds, prefetchVisibleBodies, readNativePrefetchBody } from './mailBodyPrefetch.js';
const message={id:'m',uid:42,folder:'INBOX',provider_message_id:'remote',row_version:1};
const account={id:'a',user_id:'owner',provider_connection_id:'c'};
beforeEach(()=>{vi.clearAllMocks();});
describe('native prefetch transport and policy',()=>{
  it('reads Gmail content with the authorized connection without ordinary attachment downloads',async()=>{
    vi.mocked(fetchGmailMessageContent).mockResolvedValue({complete:true,html:null,text:'Gmail',attachments:[]});
    expect(await readNativePrefetchBody({...account,mail_transport:'gmail_api'},message)).toMatchObject({text:'Gmail',gmailComplete:true});
    expect(fetchGmailMessageContent).toHaveBeenCalledWith({userId:'owner',connectionId:'c',config:{}},'remote');
    expect(collectGmailInlineImages).not.toHaveBeenCalled();expect(fetchGraphMessageBody).not.toHaveBeenCalled();
  });
  it('does not download inline images for a speculative Gmail prefetch',async()=>{
    // The reader resolves cid: images from the MIME tree it already fetched; a
    // speculative warm must not add one API call per image.
    vi.mocked(fetchGmailMessageContent).mockResolvedValue({
      complete:true,html:'<p><img src="cid:logo"></p>',text:null,
      attachments:[{part:'att-logo',filename:'logo.png',type:'image/png',size:4,isInline:true,contentId:'logo'}],
    });
    await expect(readNativePrefetchBody({...account,mail_transport:'gmail_api'},message))
      .resolves.toMatchObject({html:'<p><img src="cid:logo"></p>',gmailComplete:true});
    expect(collectGmailInlineImages).not.toHaveBeenCalled();
  });
  it('reads Graph body using immutable identity and leaves attachment metadata for demand reads',async()=>{
    vi.mocked(fetchGraphMessageBody).mockResolvedValue({contentType:'html',content:'<p>Graph</p>'});
    expect(await readNativePrefetchBody({...account,mail_transport:'microsoft_graph'},message)).toEqual({html:'<p>Graph</p>',text:null,graphComplete:true});
    expect(fetchGraphMessageBody).toHaveBeenCalledWith({userId:'owner',connectionId:'c',config:{},immutableIds:true},'remote');
    expect(fetchGmailMessageContent).not.toHaveBeenCalled();
  });
  it('does not guess missing identities or read unsupported transports',async()=>{
    expect(await readNativePrefetchBody({...account,mail_transport:'gmail_api'},{...message,provider_message_id:null})).toBeNull();
    expect(await readNativePrefetchBody({...account,mail_transport:'imap_smtp'},message)).toBeNull();
    expect(fetchGmailMessageContent).not.toHaveBeenCalled();expect(fetchGraphMessageBody).not.toHaveBeenCalled();
  });
  it('resolves the Graph immutable-id preference once for a whole prefetch batch',async()=>{
    const client={
      query:vi.fn(async(sql:string)=>{
        if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return{rows:[]};
        if(sql.includes('pg_try_advisory_xact_lock'))return{rows:[{ok:true}]};
        if(sql.includes('SELECT 1 FROM email_accounts a'))return{rows:[{owned:1}]};
        if(sql.includes('UPDATE messages SET body_prefetch_after'))return{rows:[
          {id:'m1',uid:1,folder:'INBOX',provider_message_id:'r1',row_version:1},
          {id:'m2',uid:2,folder:'INBOX',provider_message_id:'r2',row_version:1},
        ]};
        return{rows:[]};
      }),
      release:vi.fn(),
    };
    vi.mocked(pool.connect).mockResolvedValue(client as never);
    const reader=vi.fn(async()=>({html:null,text:'body'}));
    await prefetchVisibleBodies({id:'a',user_id:'owner',mail_transport:'microsoft_graph',provider_connection_id:'c'},['m1','m2'],reader);
    expect(vi.mocked(immutableIdsEnabled)).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(2);
    expect(reader).toHaveBeenCalledWith(expect.objectContaining({id:'m1'}),true);
  });
  it('pauses the account when the batch immutable-id lookup fails after the claim committed',async()=>{
    const client={
      query:vi.fn(async(sql:string)=>{
        if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return{rows:[]};
        if(sql.includes('pg_try_advisory_xact_lock'))return{rows:[{ok:true}]};
        if(sql.includes('SELECT 1 FROM email_accounts a'))return{rows:[{owned:1}]};
        if(sql.includes('UPDATE messages SET body_prefetch_after'))return{rows:[
          {id:'m1',uid:1,folder:'INBOX',provider_message_id:'r1',row_version:1},
        ]};
        return{rows:[]};
      }),
      release:vi.fn(),
    };
    vi.mocked(pool.connect).mockResolvedValue(client as never);
    vi.mocked(immutableIdsEnabled).mockRejectedValueOnce(new Error('metadata read failed'));
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
    const reader=vi.fn(async()=>({html:null,text:'body'}));
    await prefetchVisibleBodies({id:'a',user_id:'owner',mail_transport:'microsoft_graph',provider_connection_id:'c'},['m1'],reader);
    expect(reader).not.toHaveBeenCalled();
    // The same cooldown and log a failed message read produces, instead of silently dropping the batch.
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("body_prefetch_after=NOW()"),['a','owner',300]);
    expect(warn).toHaveBeenCalledWith('Visible body prefetch paused:','READ_FAILED');
    warn.mockRestore();
  });
  it('respects longer provider backoff and supports disabling speculation',()=>{
    expect(prefetchRetrySeconds({retryAfterSeconds:7200})).toBe(7200);
    expect(prefetchRetrySeconds({retryAfterSeconds:NaN})).toBe(300);
    expect(bodyPrefetchEnabled({MAIL_BODY_PREFETCH:'off'})).toBe(false);
    expect(bodyPrefetchEnabled({})).toBe(true);
  });

  const claimClient=(claimed:Array<{id:string;uid:number;folder:string;provider_message_id:string|null;row_version:number}>)=>({
    query:vi.fn(async(sql:string)=>{
      if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return{rows:[]};
      if(sql.includes('pg_try_advisory_xact_lock'))return{rows:[{ok:true}]};
      if(sql.includes('SELECT 1 FROM email_accounts a'))return{rows:[{owned:1}]};
      if(sql.includes('UPDATE messages SET body_prefetch_after'))return{rows:claimed};
      return{rows:[]};
    }),
    release:vi.fn(),
  });

  it('pauses while the account mail sync is running, without claiming rows',async()=>{
    const reader=vi.fn(async()=>({html:null,text:'body'}));
    await prefetchVisibleBodies({id:'a',user_id:'owner',mail_transport:'imap_smtp'},['m1'],reader,{isSyncRunning:()=>true});
    expect(pool.connect).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it('stops issuing reads when a sync starts mid-drain',async()=>{
    const claimed=[
      {id:'m1',uid:1,folder:'INBOX',provider_message_id:'r1',row_version:1},
      {id:'m2',uid:2,folder:'INBOX',provider_message_id:'r2',row_version:1},
      {id:'m3',uid:3,folder:'INBOX',provider_message_id:'r3',row_version:1},
    ];
    vi.mocked(pool.connect).mockResolvedValue(claimClient(claimed) as never);
    let syncRunning=false;
    const reader=vi.fn(async()=>{syncRunning=true;return{html:null,text:'body'};});
    await prefetchVisibleBodies({id:'a',user_id:'owner',mail_transport:'imap_smtp'},claimed.map(m=>m.id),reader,{isSyncRunning:()=>syncRunning});
    // The first read starts the sync; the other workers observe it before starting theirs.
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent provider reads for one prefetch pass',async()=>{
    const claimed=Array.from({length:7},(_,i)=>({id:`m${i}`,uid:i+1,folder:'INBOX',provider_message_id:`r${i}`,row_version:1}));
    vi.mocked(pool.connect).mockResolvedValue(claimClient(claimed) as never);
    let inFlight=0,max=0;
    const reader=vi.fn(async()=>{
      inFlight++;max=Math.max(max,inFlight);
      await new Promise(resolve=>setTimeout(resolve,5));
      inFlight--;
      return{html:null,text:'body'};
    });
    await prefetchVisibleBodies({id:'a',user_id:'owner',mail_transport:'imap_smtp'},claimed.map(m=>m.id),reader);
    expect(reader).toHaveBeenCalledTimes(7);
    expect(max).toBeGreaterThan(1);   // overlapped
    expect(max).toBeLessThanOrEqual(3); // but bounded
  });
});
