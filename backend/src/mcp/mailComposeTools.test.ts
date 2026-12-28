import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Grant } from './policy.js';
const f = vi.hoisted(() => ({ query: vi.fn(), read: vi.fn(), request: vi.fn(), source: vi.fn(), scan: vi.fn(), send: vi.fn(), requireMessage: vi.fn() }));
vi.mock('../index.js', () => ({imapManager:{fetchAttachment:vi.fn()}}));
vi.mock('../services/db.js', () => ({query:f.query,withTransaction:vi.fn()}));
vi.mock('./bridge.js', () => ({domainRead:f.read,domainRequest:f.request}));
vi.mock('../services/sourceAttachments.js', () => ({fetchSourceAttachment:f.source}));
vi.mock('../services/attachments/scan.js', () => ({scanAttachment:f.scan}));
vi.mock('../services/sendMail.js', () => ({executeSend:f.send}));
vi.mock('../utils/mailUtils.js', () => ({resolveAllDraftsPaths:async()=>new Set(['Drafts'])}));
vi.mock('./policy.js', async original => ({...await original<typeof import('./policy.js')>(),
  requireAccount:vi.fn(), requireFolder:vi.fn(), requireMessage:f.requireMessage,
}));
vi.mock('./operations.js', () => ({runOperation:async (...args:Parameters<typeof import('./operations.js')['runOperation']>) => {
  const [grant,,,authorize,execute,prepare] = args;
  await authorize(grant);
  return {result:await execute('operation-test',prepare ? await prepare() : {})};
}}));
import { mailComposeTools } from './mailComposeTools.js';
import { reprepareEditedMail } from './mailApprovalEdit.js';
const accountId='11111111-1111-4111-8111-111111111111';
const messageId='22222222-2222-4222-8222-222222222222';
const grant:Grant={id:messageId,user_id:messageId,client_id:null,name:'Unit test',scopes:['mail.read','mail.draft','mail.send'],
  restrictions:{accounts:null,folders:null,calendars:null,addressBooks:null},require_confirmation:true,expires_at:new Date(Date.now()+60000),revoked_at:null};
const args={accountId,to:['to@example.test'],body:'Authored body',requestId:'stable-test-id'};
async function invoke(name:string, values:Record<string,unknown>) {
  const tool=mailComposeTools.find(item=>item.definition.name===name);
  if(!tool) throw new Error('Missing test tool');
  return tool.invoke(grant,values,grant);
}
beforeEach(()=>{
  vi.clearAllMocks();
  f.requireMessage.mockImplementation(async()=>({id:messageId,account_id:accountId,folder:'Drafts'}));
  f.query.mockImplementation(async(sql:string)=>{
    if(sql.includes('FROM account_aliases')) return {rows:[{id:'33333333-3333-4333-8333-333333333333',name:null,email:'default-alias@example.test',reply_to:null,signature:null}]};
    if(sql.includes('FROM email_accounts')) return {rows:[{id:accountId,user_id:messageId,email_address:'me@example.test',signature:'Signature',folder_mappings:{drafts:'Drafts'},default_cc:['default@example.test'],default_bcc:['private@example.test'],default_alias_id:'default-alias-id',catch_all_domains:['catch.test']}]};
    if(sql.includes('SELECT uid,draft_uid_validity')) return {rows:[{uid:'42',draft_uid_validity:'7'}]};
    if(sql.includes('draft_bcc_addresses')) return {rows:[{subject:'Draft subject',to_addresses:['to@example.test'],cc_addresses:[],draft_bcc_addresses:[],draft_alias_id:null,draft_composition:{authoredBody:'Draft body',fromAddress:'shop@catch.test'}}]};
    if(sql.includes('SELECT draft_composition')) return {rows:[{draft_composition:{quotedBody:'Original quote',replyKind:'reply',replyParentMessageId:'<parent@example.test>',replyParentAccountId:accountId},draft_in_reply_to:'<parent@example.test>',draft_references:'<parent@example.test>'}]};
    if(sql.includes('SELECT uid,folder,provider_message_id')) return {rows:[{uid:42,folder:'Drafts',provider_message_id:null}]};
    throw new Error('Unexpected SQL: '+sql);
  });
  f.read.mockImplementation(async(_user:string,path:string)=>path.endsWith('/body')?{text:'Original quote',attachments:[{part:'2',filename:'original.txt',type:'text/plain',size:10}]}:{message_id:'<parent@example.test>',thread_references:'<ancestor@example.test>'});
  f.request.mockResolvedValue({status:200,body:{ok:true}});
  f.source.mockResolvedValue(Buffer.from('attachment'));
  f.scan.mockResolvedValue('clean');
  f.send.mockImplementation(async(_user:string,payload:unknown,_key:unknown,options:{prepareOnly?:boolean})=>options.prepareOnly
    ? {status:200,body:{ok:true},prepared:{senderEmail:'me@example.test',payload}}
    : {status:200,body:{ok:true}});
});
describe('MCP composition passes the real domain contract',()=>{
  it('replaces a draft by complete identity and preserves its reply context',async()=>{
    await invoke('update_draft',{...args,messageId});
    expect(f.request).toHaveBeenCalledWith(messageId,'POST','/mail/draft',expect.objectContaining({
      existingDraft:{accountId,uid:'42',folder:'Drafts',uidValidity:'7'},
      quotedBody:'Original quote',inReplyTo:'<parent@example.test>',replyKind:'reply',
      cc:['default@example.test'],bcc:['private@example.test'],editedSignature:'Signature',
    }),'operation-test');
  });
  it('uses an RFC parent reference rather than a row UUID in replies',async()=>{
    await invoke('reply_email',{...args,messageId,cc:[],bcc:[]});
    expect(f.send).toHaveBeenCalledWith(messageId,expect.objectContaining({replyParentMessageId:'<parent@example.test>',cc:[],bcc:[]}),null,{prepareOnly:true});
  });
  it('freezes and scans forwarded bytes before preparing a send',async()=>{
    await invoke('forward_email',{...args,messageId,forwardedAttachments:[{messageId,part:'2'}]});
    expect(f.source).toHaveBeenCalledWith(expect.objectContaining({maxBytes:1024*1024}));
    expect(f.scan).toHaveBeenCalledWith(Buffer.from('attachment'),expect.any(AbortSignal));
    expect(f.send).toHaveBeenCalledWith(messageId,expect.objectContaining({forwardedAttachments:[],attachments:[expect.objectContaining({content:Buffer.from('attachment').toString('base64')})]}),null,{prepareOnly:true});
  });
  it.each([[' Text/Plain; charset=utf-8 ','text/plain'],['invalid header',undefined]])('normalizes forwarded MIME %s before freezing a draft',async(type,expected)=>{
    f.read.mockResolvedValue({text:'Original',attachments:[{part:'2',filename:'file.txt',type,size:10}]});
    await invoke('create_draft',{...args,forwardedAttachments:[{messageId,part:'2'}]});
    expect(f.request).toHaveBeenCalledWith(messageId,'POST','/mail/draft',expect.objectContaining({
      attachments:[{filename:'file.txt',content:Buffer.from('attachment').toString('base64'),contentType:expected}],
    }),'operation-test');
  });
  it('revalidates human edits and regenerates the exact approval preview',async()=>{
    const prepared={senderEmail:'me@example.test',senderName:'Owner',payload:{accountId,to:['old@example.test'],cc:[],bcc:[],subject:'Old',body:'Old body',bodyIsHtml:false,editedSignature:'Configured',editedSignatureIsHtml:true,attachments:[],forwardedAttachments:[],priority:'normal'},review:{kind:'mail',signatureMode:'configured'}};
    const edited=await reprepareEditedMail(messageId,prepared,{to:['edited@example.test'],cc:[],bcc:['private@example.test'],subject:'Edited',body:'Edited body',bodyIsHtml:true,bodyChanged:true,signature:'Edited signature',signatureIsHtml:true,signatureChanged:true});
    expect(f.send).toHaveBeenCalledWith(messageId,expect.objectContaining({to:['edited@example.test'],bcc:['private@example.test'],subject:'Edited',body:'Edited body',editedSignature:'Edited signature'}),null,
      {prepareOnly:true,expectedSenderEmail:'me@example.test',expectedSenderName:'Owner'});
    expect(edited.review).toMatchObject({kind:'mail',to:['edited@example.test'],bcc:['private@example.test'],subject:'Edited',signatureMode:'override'});
  });
  it('keeps the frozen HTML body and configured signature when only recipients change',async()=>{
    const prepared={senderEmail:'me@example.test',senderName:'Owner',payload:{accountId,to:['old@example.test'],cc:[],bcc:[],subject:'Old',body:'<p>Rich body</p>',bodyIsHtml:true,editedSignature:'<strong>Configured</strong>',editedSignatureIsHtml:true,attachments:[],forwardedAttachments:[],priority:'normal'},review:{kind:'mail',signatureMode:'configured'}};
    const edited=await reprepareEditedMail(messageId,prepared,{to:['edited@example.test'],cc:[],bcc:[],subject:'Old',body:'ignored editor snapshot',bodyIsHtml:true,bodyChanged:false,signature:'ignored editor snapshot',signatureIsHtml:true,signatureChanged:false});
    expect(f.send).toHaveBeenCalledWith(messageId,expect.objectContaining({to:['edited@example.test'],body:'<p>Rich body</p>',bodyIsHtml:true,editedSignature:'<strong>Configured</strong>',editedSignatureIsHtml:true}),null,
      {prepareOnly:true,expectedSenderEmail:'me@example.test',expectedSenderName:'Owner'});
    expect(edited.review).toMatchObject({kind:'mail',to:['edited@example.test'],signatureMode:'configured'});
  });
  it('refuses oversized forwarded data before calling the send pipeline',async()=>{
    f.source.mockResolvedValue(Buffer.alloc(1024*1024+1));
    await expect(invoke('send_email',{...args,forwardedAttachments:[{messageId,part:'2'}]})).rejects.toThrow('byte budget');
    expect(f.send).not.toHaveBeenCalled();
  });
  it('passes the superseded draft identity so the send consumes the draft',async()=>{
    await invoke('send_email',{...args,draftMessageId:messageId});
    expect(f.send).toHaveBeenCalledWith(messageId,expect.objectContaining({draftMessageId:messageId}),null,{prepareOnly:true});
  });
  it('refuses a cleanup reference to a draft of another account',async()=>{
    f.requireMessage.mockResolvedValueOnce({id:'33333333-3333-4333-8333-333333333333',account_id:'99999999-9999-4999-8999-999999999999',folder:'Drafts'});
    await expect(invoke('send_email',{...args,draftMessageId:'33333333-3333-4333-8333-333333333333'})).rejects.toThrow('Only an existing draft in the selected account');
    expect(f.send).not.toHaveBeenCalled();
  });
  it('consumes the draft a reply send supersedes',async()=>{
    await invoke('reply_email',{...args,messageId,draftMessageId:messageId,cc:[],bcc:[]});
    expect(f.send).toHaveBeenCalledWith(messageId,expect.objectContaining({draftMessageId:messageId}),null,{prepareOnly:true});
  });
  it('sends through an explicit catch-all From without applying the default alias',async()=>{
    await invoke('send_email',{...args,fromAddress:'shop@catch.test'});
    const payload=f.send.mock.calls.at(-1)?.[1] as Record<string,unknown>;
    expect(payload.fromAddress).toBe('shop@catch.test');
    expect(payload.aliasId).toBeUndefined();
  });
  it('rejects conflicting alias and catch-all From before caller approval',async()=>{
    await expect(invoke('send_email',{...args,aliasId:'33333333-3333-4333-8333-333333333333',fromAddress:'shop@catch.test'}))
      .rejects.toMatchObject({code:'SENDER_IDENTITY_CONFLICT',status:400});
    expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects a catch-all From outside the account domains while saving a draft',async()=>{
    await expect(invoke('create_draft',{...args,fromAddress:'shop@other.test'}))
      .rejects.toMatchObject({code:'CATCH_ALL_SENDER_NOT_ALLOWED',status:400});
    expect(f.request).not.toHaveBeenCalled();
  });
  it('reads the saved catch-all From back from a draft',async()=>{
    const result=await invoke('get_draft',{messageId});
    expect(result.draft).toMatchObject({messageId,fromAddress:'shop@catch.test',body:'Draft body'});
  });
});
