/**
 * i18n locale test — run with: node --test src/locales/i18n.test.ts
 *
 * SUITE 1 — source coverage
 *   Every key in the locale files must be referenced at least once in the
 *   frontend source. Keys with no reference are dead and should be removed.
 *   Fix dead keys before fixing missing translations (Suite 2) — otherwise
 *   you'll add translations for keys that should be deleted.
 *
 *   Failure example:
 *     ✖ no unused keys
 *       Unused keys (remove from all locale files or add a source reference):
 *         - admin.rules.legacyTitle
 *
 *   Fix A — remove: delete the key from every locale file if it is genuinely dead.
 *
 *   Fix B — keep: if the key is referenced dynamically (e.g. via a variable passed
 *   to t()), add it to DYNAMIC_KEYS so the test does not flag it:
 *
 *     const DYNAMIC_KEYS = new Set([
  // CE v2 candidate-only keys selected by CE UI/configuration surface.
  'admin.messageList.markReadDelaySeconds_few',
  'admin.messageList.markReadDelaySeconds_many',
  'admin.messageList.markReadDelaySeconds_one',
  'conversation.account',
  'conversation.accounts',
  'conversation.apply',
  'conversation.archive',
  'conversation.attachment',
  'conversation.attachmentCount_few',
  'conversation.attachmentCount_many',
  'conversation.attachmentCount_one',
  'conversation.automatedSeries',
  'conversation.bcc',
  'conversation.bodyLabel',
  'conversation.bulkActions',
  'conversation.cancel',
  'conversation.cc',
  'conversation.close',
  'conversation.collapse',
  'conversation.collapseConversation',
  'conversation.confirm',
  'conversation.confirmArchiveBody',
  'conversation.confirmArchiveTitle',
  'conversation.confirmDeleteBody',
  'conversation.confirmDeleteTitle',
  'conversation.confirmMoveBody',
  'conversation.confirmMoveTitle',
  'conversation.conversationCount_few',
  'conversation.conversationCount_many',
  'conversation.conversationCount_one',
  'conversation.conversationReader',
  'conversation.readerOff',
  'conversation.readerOn',
  'conversation.groupIntoConversationsOn',
  'conversation.copies',
  'conversation.copyCount_few',
  'conversation.copyCount_many',
  'conversation.copyCount_one',
  'conversation.copyDetails',
  'conversation.copyUsed',
  'conversation.date',
  'conversation.delete',
  'conversation.deselectAll',
  'conversation.diagnosticsConfidence',
  'conversation.diagnosticsCopyCount',
  'conversation.diagnosticsKind',
  'conversation.diagnosticsLogicalMessages',
  'conversation.diagnosticsNoOverrides',
  'conversation.diagnosticsNone',
  'conversation.diagnosticsOverrides',
  'conversation.diagnosticsParent',
  'conversation.diagnosticsThreadingReason',
  'conversation.diagnosticsTitle',
  'conversation.downloadAttachment',
  'conversation.exitSelection',
  'conversation.expand',
  'conversation.expandConversation',
  'conversation.folder',
  'conversation.forceExclude',
  'conversation.forceInclude',
  'conversation.forward',
  'conversation.from',
  'conversation.hideFullHeaders',
  'conversation.hideQuotedText',
  'conversation.imagesBlocked',
  'conversation.keyboardHint',
  'conversation.label',
  'conversation.latestOwnReply',
  'conversation.listLabel',
  'conversation.loadBody',
  'conversation.loadBodyFailed',
  'conversation.loadFailed',
  'conversation.loadImages',
  'conversation.loadMore',
  'conversation.loading',
  'conversation.loadingBody',
  'conversation.lock',
  'conversation.locked',
  'conversation.logicalCount',
  'conversation.logicalCount_few',
  'conversation.logicalCount_many',
  'conversation.logicalCount_one',
  'conversation.manualActions',
  'conversation.markRead',
  'conversation.markUnread',
  'conversation.mergeConversations',
  'conversation.mergeInto',
  'conversation.mergeTargetPrompt',
  'conversation.messageCount',
  'conversation.messageCount_few',
  'conversation.messageCount_many',
  'conversation.messageCount_one',
  'conversation.messagesLabel',
  'conversation.move',
  'conversation.moveToConversation',
  'conversation.moveToConversationPrompt',
  'conversation.noBody',
  'conversation.noConversations',
  'conversation.noConversationsDesc',
  'conversation.noSubject',
  'conversation.physicalCopy',
  'conversation.read',
  'conversation.rebuildConversations',
  'conversation.rebuildDryRun',
  'conversation.reply',
  'conversation.replyAll',
  'conversation.retryLoading',
  'conversation.scopeAccountCopies',
  'conversation.scopeAllCopies',
  'conversation.scopeThisAccount',
  'conversation.scopeThisCopy',
  'conversation.scopeTitle',
  'conversation.scopeWarning',
  'conversation.scopeWholeConversation',
  'conversation.scrollToMessage',
  'conversation.selectAll',
  'conversation.selectConversationAria',
  'conversation.selectPage',
  'conversation.selectedCount_few',
  'conversation.selectedCount_many',
  'conversation.selectedCount_one',
  'conversation.seriesOff',
  'conversation.seriesSmart',
  'conversation.seriesStrict',
  'conversation.showFullHeaders',
  'conversation.showQuotedText',
  'conversation.split',
  'conversation.splitMessageAndReplies',
  'conversation.splitMessageOnly',
  'conversation.star',
  'conversation.subject',
  'conversation.threadingDiagnostics',
  'conversation.to',
  'conversation.unknownSender',
  'conversation.unlockConversation',
  'conversation.unlocked',
  'conversation.unread',
  'conversation.unreadCount',
  'conversation.unstar',
  'conversation.whyGrouped',
  'conversation.you',
  'message.attachment_few',
  'message.attachment_many',
  'messageList.bulkArchived.failBody_few',
  'messageList.bulkArchived.failBody_many',
  'messageList.bulkArchived.title_few',
  'messageList.bulkArchived.title_many',
  'messageList.bulkDeleted.failBody_few',
  'messageList.bulkDeleted.failBody_many',
  'messageList.bulkDeleted.title_few',
  'messageList.bulkDeleted.title_many',
  'messageList.bulkMoved.failBody_few',
  'messageList.bulkMoved.failBody_many',
  'messageList.bulkMoved.title_few',
  'messageList.bulkMoved.title_many',
  'sidebar.hiddenFolders_few',
  'sidebar.hiddenFolders_many',
  // CE v2 candidate-only keys are selected by the CE UI/configuration surface.
  'admin.messageList.markReadDelaySeconds_few',
  'admin.messageList.markReadDelaySeconds_many',
  'admin.messageList.markReadDelaySeconds_one',
  'conversation.account',
  'conversation.accounts',
  'conversation.apply',
  'conversation.archive',
  'conversation.attachment',
  'conversation.attachmentCount_few',
  'conversation.attachmentCount_many',
  'conversation.attachmentCount_one',
  'conversation.automatedSeries',
  'conversation.bcc',
  'conversation.bodyLabel',
  'conversation.bulkActions',
  'conversation.cancel',
  'conversation.cc',
  'conversation.close',
  'conversation.collapse',
  'conversation.collapseConversation',
  'conversation.confirm',
  'conversation.confirmArchiveBody',
  'conversation.confirmArchiveTitle',
  'conversation.confirmDeleteBody',
  'conversation.confirmDeleteTitle',
  'conversation.confirmMoveBody',
  'conversation.confirmMoveTitle',
  'conversation.conversationCount_few',
  'conversation.conversationCount_many',
  'conversation.conversationCount_one',
  'conversation.conversationReader',
  'conversation.readerOff',
  'conversation.readerOn',
  'conversation.groupIntoConversationsOn',
  'conversation.copies',
  'conversation.copyCount_few',
  'conversation.copyCount_many',
  'conversation.copyCount_one',
  'conversation.copyDetails',
  'conversation.copyUsed',
  'conversation.date',
  'conversation.delete',
  'conversation.deselectAll',
  'conversation.diagnosticsConfidence',
  'conversation.diagnosticsCopyCount',
  'conversation.diagnosticsKind',
  'conversation.diagnosticsLogicalMessages',
  'conversation.diagnosticsNoOverrides',
  'conversation.diagnosticsNone',
  'conversation.diagnosticsOverrides',
  'conversation.diagnosticsParent',
  'conversation.diagnosticsThreadingReason',
  'conversation.diagnosticsTitle',
  'conversation.downloadAttachment',
  'conversation.exitSelection',
  'conversation.expand',
  'conversation.expandConversation',
  'conversation.folder',
  'conversation.forceExclude',
  'conversation.forceInclude',
  'conversation.forward',
  'conversation.from',
  'conversation.hideFullHeaders',
  'conversation.hideQuotedText',
  'conversation.imagesBlocked',
  'conversation.keyboardHint',
  'conversation.label',
  'conversation.latestOwnReply',
  'conversation.listLabel',
  'conversation.loadBody',
  'conversation.loadBodyFailed',
  'conversation.loadFailed',
  'conversation.loadImages',
  'conversation.loadMore',
  'conversation.loading',
  'conversation.loadingBody',
  'conversation.lock',
  'conversation.locked',
  'conversation.logicalCount',
  'conversation.logicalCount_few',
  'conversation.logicalCount_many',
  'conversation.logicalCount_one',
  'conversation.manualActions',
  'conversation.markRead',
  'conversation.markUnread',
  'conversation.mergeConversations',
  'conversation.mergeInto',
  'conversation.mergeTargetPrompt',
  'conversation.messageCount',
  'conversation.messageCount_few',
  'conversation.messageCount_many',
  'conversation.messageCount_one',
  'conversation.messagesLabel',
  'conversation.move',
  'conversation.moveToConversation',
  'conversation.moveToConversationPrompt',
  'conversation.noBody',
  'conversation.noConversations',
  'conversation.noConversationsDesc',
  'conversation.noSubject',
  'conversation.physicalCopy',
  'conversation.read',
  'conversation.rebuildConversations',
  'conversation.rebuildDryRun',
  'conversation.reply',
  'conversation.replyAll',
  'conversation.retryLoading',
  'conversation.scopeAccountCopies',
  'conversation.scopeAllCopies',
  'conversation.scopeThisAccount',
  'conversation.scopeThisCopy',
  'conversation.scopeTitle',
  'conversation.scopeWarning',
  'conversation.scopeWholeConversation',
  'conversation.scrollToMessage',
  'conversation.selectAll',
  'conversation.selectConversationAria',
  'conversation.selectPage',
  'conversation.selectedCount_few',
  'conversation.selectedCount_many',
  'conversation.selectedCount_one',
  'conversation.seriesOff',
  'conversation.seriesSmart',
  'conversation.seriesStrict',
  'conversation.showFullHeaders',
  'conversation.showQuotedText',
  'conversation.split',
  'conversation.splitMessageAndReplies',
  'conversation.splitMessageOnly',
  'conversation.star',
  'conversation.subject',
  'conversation.threadingDiagnostics',
  'conversation.to',
  'conversation.unknownSender',
  'conversation.unlockConversation',
  'conversation.unlocked',
  'conversation.unread',
  'conversation.unreadCount',
  'conversation.unstar',
  'conversation.whyGrouped',
  'conversation.you',
  'message.attachment_few',
  'message.attachment_many',
  'messageList.bulkArchived.failBody_few',
  'messageList.bulkArchived.failBody_many',
  'messageList.bulkArchived.title_few',
  'messageList.bulkArchived.title_many',
  'messageList.bulkDeleted.failBody_few',
  'messageList.bulkDeleted.failBody_many',
  'messageList.bulkDeleted.title_few',
  'messageList.bulkDeleted.title_many',
  'messageList.bulkMoved.failBody_few',
  'messageList.bulkMoved.failBody_many',
  'messageList.bulkMoved.title_few',
  'messageList.bulkMoved.title_many',
  'sidebar.hiddenFolders_few',
  'sidebar.hiddenFolders_many',
 *       'admin.tabs.accounts',   // t(tab.labelKey) where labelKey is set at runtime
 *       // CE v2 labels selected by runtime UI/configuration.
  'conversation.apply',
  'conversation.attachmentCount_few',
  'conversation.attachmentCount_many',
  'conversation.attachmentCount_one',
  'conversation.automatedSeries',
  'conversation.confirmArchiveBody',
  'conversation.confirmArchiveTitle',
  'conversation.confirmDeleteBody',
  'conversation.confirmDeleteTitle',
  'conversation.confirmMoveBody',
  'conversation.confirmMoveTitle',
  'conversation.conversationCount_few',
  'conversation.conversationCount_many',
  'conversation.conversationCount_one',
  'conversation.copyDetails',
  'conversation.copyUsed',
  'conversation.diagnosticsConfidence',
  'conversation.diagnosticsCopyCount',
  'conversation.diagnosticsKind',
  'conversation.diagnosticsLogicalMessages',
  'conversation.diagnosticsNoOverrides',
  'conversation.diagnosticsNone',
  'conversation.diagnosticsOverrides',
  'conversation.diagnosticsParent',
  'conversation.diagnosticsThreadingReason',
  'conversation.downloadAttachment',
  'conversation.hideQuotedText',
  'conversation.keyboardHint',
  'conversation.locked',
  'conversation.mergeInto',
  'conversation.noBody',
  'conversation.read',
  'conversation.rebuildConversations',
  'conversation.rebuildDryRun',
  'conversation.scopeThisAccount',
  'conversation.scrollToMessage',
  'conversation.seriesOff',
  'conversation.seriesSmart',
  'conversation.seriesStrict',
  'conversation.showQuotedText',
  'conversation.subject',
  'conversation.threadingDiagnostics',
  'conversation.unlocked',
]);
 *
 *   The test scans for the key string anywhere in *.js / *.tsx files under src/,
 *   excluding the locale files themselves. A key counts as referenced if it
 *   appears literally in the source — even in a comment or property assignment.
 *
 * SUITE 2 — key coverage
 *   Every key present in any locale file must exist in all locale files.
 *
 *   Failure example:
 *     ✖ de has no missing keys
 *       Missing keys:
 *         - admin.rules.title
 *
 *   Fix: open de.json, navigate to admin → rules and add the missing key
 *   with a proper translation. Do NOT copy the English value — translate it.
 *   The dotted path admin.rules.title maps to { "admin": { "rules": { "title": "…" } } }.
 *   Create parent sections if they don't exist yet.
 *
 * SUITE 3 — value uniqueness
 *   For each key, every locale must have a distinct translated value.
 *   Two locales sharing the same string usually means one was never translated.
 *
 *   Failure example:
 *     ✖ admin.sso.allowInsecure
 *       Unexpected duplicate values:
 *         de = en: "Allow local / self-signed connections"
 *
 *   Fix A — translate: open de.json and replace the English string with
 *   the German translation.
 *
 *   Fix B — whitelist: if the strings are legitimately identical (see below),
 *   add an entry to SAME_VALUE_ALLOWED:
 *
 *     'some.key': 'any'              // brand name / placeholder, same everywhere
 *     'some.key': [['de', 'en']]     // only this pair may share a value
 *     'some.key': [['en','fr'],      // two independent groups; cross-group
 *                  ['es','it']]      // duplicates would still fail
 *
 * SUITE 4 — hardcoded user-facing strings
 *   JSX source must not contain user-visible string literals outside of t().
 *   Two patterns are flagged:
 *     A) Attribute values — title="…", placeholder="…", aria-label="…", alt="…"
 *        with a plain string instead of {t('…')}
 *     B) Text nodes — natural-language text between JSX tags not in { }
 *
 *   Failure example:
 *     ✖ no hardcoded user-facing strings
 *       Hardcoded strings found (wrap in t() and add a locale key):
 *         ComposeModal.tsx:1038  title="Minimize"
 *
 *   Fix:
 *     1. Replace the hardcoded value with a t() call:
 *          Before: title="Minimize"
 *          After:  title={t('compose.toolbar.minimize')}
 *     2. Add the key to en.json with the English string.
 *     3. Run the locale tests — Suite 1 will list the other locales that
 *        now need the key. Translate it in each.
 *
 *   If a string is intentionally hardcoded (technical term, placeholder, brand
 *   name) add it to HARDCODED_OK with a short comment explaining why.
 *
 * WHEN TO TRANSLATE vs WHITELIST
 *   Translate when the value is a regular word or sentence with a natural
 *   equivalent in the target language.
 *
 *   Whitelist when:
 *   - Brand names / proper nouns (Gmail, iCloud, Outlook)
 *   - Hostnames, URLs, UUID-format placeholders (imap.gmail.com, xxxxxxxx-…)
 *   - Technical abbreviations used internationally (SSO, Cc, Bcc, Port)
 *   - A word spelled identically in both languages: "Spam" (de/en),
 *     "Version" (de/en/fr), "Alias" (es/fr/it), "Archive" (en/fr)
 *   - Two Romance languages sharing the same translation: es+it say "contiene",
 *     es+fr say "De" for "From"
 *
 *   When in doubt, translate. Whitelist only when a translation would produce
 *   the identical string anyway.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import i18next from 'i18next';
import { auditSource } from '../../scripts/i18n-source.ts';
import { interpolationVariables } from '../../scripts/i18n-interpolation.ts';

const dir = dirname(fileURLToPath(import.meta.url));

// Keys where identical values across some locales are intentional.
//
// 'any'          — all locales may share this value (brand names, universal placeholders)
// [['a','b',...]]— only these specific language groups may share a value
//
// Two locales sharing a value is only allowed if both appear in the same group.
// Any unlisted pair will still fail.
type SameValueRule = 'any' | string[][];

const SAME_VALUE_ALLOWED: Record<string, SameValueRule> = {
  // Shared dictionary spellings, not untranslated fallback strings.
  'attachment.archive.folder': [['en', 'pl']],
  'attachment.archive.list': [['de', 'fr'], ['es', 'pl']],
  // Established shared terms, reviewed only for these locale pairs.
  'attachment.signatures.email': [['cs', 'fr', 'it', 'pl']],
  'attachment.signatures.field': [['cs', 'pl']],
  'attachment.signatures.fullDocument': [['es', 'it']],
  'attachment.signatures.number': [['cs', 'pl'], ['en', 'fr'], ['es', 'it']],
  'attachment.signatures.organization': [['de', 'fr']],
  'attachment.signatures.title': [['cs', 'pl'], ['en', 'fr']],
  // General is the same section name in English and Spanish.
  'admin.tabs.groupAccountMail': [['en', 'es']],
  // Protocol names and the noun "port" have identical spellings in these locales.
  'admin.systemEmail.starttlsOption': [['cs', 'en', 'fr', 'pl']],
  'admin.systemEmail.tlsOption': [['cs', 'en', 'fr', 'pl']],
  // Firebase Cloud Messaging is the product's own name in every locale.
  'admin.push.instantTransportFcm': 'any',
  // Emoji is an established loanword in these languages.
  'compose.toolbar.emoji': [['cs', 'de', 'en', 'es', 'it', 'pl']],
  // Example hostname placeholder shared by all locales for catch-all domain settings.
  'admin.accounts.catchAllDomainsPh': 'any',
  // Czech/Polish both use "faktura"; from: is untranslated search syntax.
  'messageList.searchHelp.example': [['cs', 'pl']],
  // Shared date nouns: Date (English/French), Data (Italian/Polish), Datum (Czech/German).
  'message.date': [['en', 'fr'], ['it', 'pl'], ['cs', 'de']],
  // Minute is the same standard time-unit noun in these language groups.
  'queue.minute': [['cs', 'pl'], ['de', 'en', 'fr'], ['es', 'it']],
  // Reminder delivery nouns and device labels share spellings across these groups.
  'admin.reminders.modeNotification': [['en', 'fr']],
  'admin.reminders.modeAlarm': [['de', 'en', 'pl']],
  'admin.reminders.deviceTitle': [['es', 'it']],
  'calendar.reminderMode': [['en', 'fr'], ['es', 'it']],
  'calendar.reminderModeNotification': [['en', 'fr']],
  'calendar.reminderModeAlarm': [['de', 'en', 'pl']],
  // The hour abbreviation is the same unit symbol in these locales.
  'calendar.reminderHours': [['cs', 'en', 'es', 'fr', 'it', 'pl']],
  // Provider and protocol names are the same word in every language these files cover.
  'contacts.booksManager.sourceGoogle': 'any',
  'calendar.sourceCategoryGoogle': 'any',
  'calendar.sourceCategoryMicrosoft': 'any',
  'calendar.sourceCategorySystem': 'any',
  'contacts.booksManager.sources': 'any',
  // "Password" is the same word in English and Italian.
  'admin.integrations.carddav.password': 'any',
  'contacts.booksManager.sourceMicrosoft': 'any',
  'contacts.booksManager.sourceDav': 'any',
  'contacts.booksManager.dav': 'any',
  'admin.accounts.diagnostics.collections': 'any',
  'admin.accounts.diagnostics.identity': 'any',
  // "no" and "push" are the same word in several of these languages.
  'admin.accounts.diagnostics.no': 'any',
  'admin.accounts.diagnostics.push': 'any',
  // Words that are genuinely the same in these languages: provider names, protocol names, and the
  // international vocabulary the settings screens already share.
  'admin.accounts.diagnostics.provider': 'any',
  'admin.accounts.diagnostics.status': 'any',
  'admin.accounts.diagnostics.transport': 'any',
  'contacts.booksManager.contactsCount': 'any',
  'contacts.booksManager.general': 'any',
  'contacts.booksManager.importExport': 'any',
  'contacts.booksManager.nameLabel': 'any',
  'contacts.booksManager.providerLabel': 'any',
  // These translations intentionally share an international/common spelling.
  'contacts.booksManager.accountLabel': [['de', 'pl'], ['en', 'it']],
  'calendar.calendarColor': [['en', 'es']],
  'contacts.booksManager.sourceLabel': 'any',
  'contacts.booksManager.sourceLocal': 'any',
  'contacts.booksManager.sync': 'any',
  'contacts.booksManager.visible': 'any',
  // Account UI includes established protocol, provider, and file-format names.
  'accountUi.brandCalDAV': 'any',
  'accountUi.brandCardDAV': 'any',
  'accountUi.colorValue': 'any',
  'accountUi.contactsNumber': 'any',
  'accountUi.contactsNumber_few': 'any',
  'accountUi.contactsNumber_many': 'any',
  'accountUi.contactsNumber_one': 'any',
  'accountUi.contactsNumber_other': 'any',
  'accountUi.contactsNumber_two': 'any',
  'accountUi.contactsNumber_zero': 'any',
  'accountUi.formatGoogleCsv': 'any',
  'accountUi.formatOutlookCsv': 'any',
  'accountUi.formatVcard': 'any',
  'accountUi.general': 'any',
  'accountUi.import': 'any',
  'accountUi.intervalMinutes': 'any',
  'accountUi.intervalMinutes_few': 'any',
  'accountUi.intervalMinutes_many': 'any',
  'accountUi.intervalMinutes_one': 'any',
  'accountUi.intervalMinutes_other': 'any',
  'accountUi.intervalMinutes_two': 'any',
  'accountUi.intervalMinutes_zero': 'any',
  'accountUi.password': 'any',
  'accountUi.providersNative': 'any',
  'accountUi.resourceName': 'any',
  'accountUi.servers': 'any',
  'accountUi.services': 'any',
  'accountUi.subscriptions': 'any',
  'accountUi.transportGoogleCalendar': 'any',
  'accountUi.transportGoogleContacts': 'any',
  'accountUi.transportMicrosoft': 'any',

  'providers.syncError.service.mail': 'any',
  'providers.syncError.service.calendar': 'any',
  'providers.syncError.service.contacts': 'any',
  'calendar.contactDateEvent': 'any', // Interpolation-only title template.
  // Product names: the same in every language by design (P06's transport names in a size refusal).
  'compose.limitTransportGraph': 'any',
  'compose.limitTransportGmail': 'any',
  'calendar.unnamedContact': [['en', 'fr'], ['cs', 'de', 'pl']],
  'layouts.compact.label': [['en', 'fr']],
  'mailFolders.archive': [['cs', 'de']],
  'mailFolders.spam': [['cs', 'de', 'en', 'it', 'pl']],
  // "Spam"/"Antispam" are universal loanwords (same rule as mailFolders.spam).
  'spam.badgeSpam': [['cs', 'de', 'en', 'es', 'fr', 'it', 'pl']],
  'spam.settingsTitle': [['cs', 'de', 'en', 'es', 'fr', 'it']],
  // cs/pl share the "Metoda:" grammar for the explain template.
  'spam.explainMethod': [['cs', 'pl']],
  'calendar.agenda': 'any', // Common calendar term in these languages.
  'calendar.caldav': 'any',
  'calendar.day6': [['cs', 'pl']],
  'calendar.icsWebcal': 'any',
  'calendar.sourceUrl': 'any',
  // Settings -> Accounts: "Calendario" is the same in Spanish and Italian.
  'admin.accounts.services.calendar': [['es', 'it']],
  // "Contacts" is the same word in these language groups, as it already is elsewhere in the file.
  'admin.accounts.services.contacts': [['en', 'fr'], ['cs', 'pl']],
  // The provider names, identical in every language by design.
  'admin.accounts.services.google': 'any',
  // "Transport" is the same loanword in these languages, as it already is for other transport labels.
  'admin.accounts.transport': 'any',
  'admin.accounts.services.microsoft': 'any',
  // Settings -> Accounts: the mailbox kind and the product names it covers are proper nouns.
  'admin.accounts.addAccountFlow.microsoft': 'any',
  'admin.accounts.addAccountFlow.google': 'any',
  'admin.accounts.addAccountFlow.imap': 'any',
  'admin.accounts.addAccountFlow.microsoftDescription': 'any',
  'admin.accounts.addAccountFlow.googleDescription': 'any',
  // Exact shared spellings: English/French conversation, conversations and strict.
  'conversation.label': [['en', 'fr']],
  'conversation.conversationCount_one': [['en', 'fr']],
  'conversation.conversationCount_few': [['en', 'fr']],
  'conversation.conversationCount_many': [['en', 'fr']],
  'conversation.conversationCount_other': [['en', 'fr']],
  'conversation.seriesStrict': [['en', 'fr']],
  // Shared nouns: Copies/Kopie, Typ/Tipo, and English/French messages.
  'conversation.diagnosticsCopyCount': [['cs', 'pl'], ['en', 'fr']],
  'conversation.diagnosticsKind': [['de', 'pl'], ['es', 'it']],
  'conversation.logicalCount': [['en', 'fr']],
  // An em dash denotes an absent diagnostic value in these nine locales.
  'conversation.diagnosticsNone': [['cs', 'de', 'en', 'es', 'fr', 'it', 'pl', 'ru', 'zhCN']],
  // ── Universal placeholders / brand names (all locales share) ───────────────
  'admin.about.kofi':                       'any', // Ko-fi — brand name, same everywhere
  'admin.about.githubSponsors':             'any', // GitHub Sponsors — product name, same everywhere
  'admin.ai.subscriptionProviderChatgpt':    'any', // ChatGPT Plus/Pro (Codex Subscription) — product name, same everywhere
  'admin.categories.gtdReveal':             'any', // "GTD" — brand-like acronym, same everywhere
  'admin.accounts.imapHostPh':              'any', // imap.gmail.com
  'admin.accounts.presetGmail':             'any', // Gmail
  'admin.accounts.presetIcloud':            'any', // iCloud
  'admin.accounts.presetYahoo':             'any', // Yahoo Mail
  'admin.accounts.smtpHostPh':              'any', // smtp.gmail.com
  'admin.ai.baseUrlPh':                      'any', // http://localhost:11434/v1
  'admin.ai.chatgptModelPh':                 'any', // gpt-5.6-luna
  'admin.appearance.customCssPlaceholder':   'any', // CSS code snippet, same in all locales
  'admin.integrations.microsoft.clientIdPh':'any', // xxxxxxxx-xxxx-…
  'admin.integrations.google.clientIdPh':   'any', // 1234567890-abc.apps.googleusercontent.com
  'admin.integrations.microsoft.title':     'any', // Microsoft 365 / Outlook.com
  'admin.security.totpVerifyPh':            'any', // 000000
  'admin.sso.adminGroupClaimPh':            'any', // groups
  'admin.sso.adminGroupValuePh':            'any', // mailflow-admins
  'admin.sso.issuerUrlPh':                  'any', // https://accounts.google.com
  'admin.sso.scopesPh':                     'any', // openid email profile
  'login.totp.placeholder':                 'any', // 000000

  // ── Specific language groups ───────────────────────────────────────────────
  // "Version" — same spelling in de, en, fr
  'admin.about.version': [['de', 'en', 'fr']],
  // "via" (on-behalf-of sender, #366) — identical preposition in en and fr
  'message.via': [['en', 'fr']],
  // "Account" — identical in en/it; "Konto" — identical in de/pl
  'admin.cleanup.account': [['en', 'it'], ['de', 'pl']],
  // "{{n}} min" — the "min" abbreviation is shared in en, es, fr, it
  'admin.lock.autoLockMin': [['cs', 'en', 'es', 'fr', 'it', 'pl']],
  // External-calendar sync cadence: the Latin "min" abbreviation is shared here.
  'calendar.sourceSyncMinutes': [['cs', 'en', 'es', 'fr', 'it', 'pl']],

  // "Website" — international term, same in de and en
  'admin.about.website': [['de', 'en']],

  // "Plugins" — loanword, same spelling in de and en (it uses singular "Plugin")
  'admin.tabs.plugins':  [['de', 'en']],
  'admin.plugins.title': [['de', 'en']],

  // "Alias" — Latin origin, same spelling in es, fr, it
  'admin.accounts.aliases': [['es', 'fr', 'it'], ['cs', 'pl']],
  'admin.aliases.title':     [['es', 'fr', 'it'], ['cs', 'pl']],


  // email placeholder — example.com address looks the same in en, ru, zhCN
  'admin.accounts.emailPh':    [['en', 'ru', 'zhCN']],
  'admin.aliases.emailPh':     [['de', 'en', 'ru', 'zhCN']],
  'admin.privacy.addDomainPh': [['cs', 'de', 'en', 'pl', 'ru', 'zhCN']],
  'admin.privacy.addSenderPh': [['en', 'ru', 'zhCN']],
  'admin.aliases.replyToLabel': [['en', 'pl']],

  'admin.rules.actionForwardPlaceholder': [['es', 'it']],
  'admin.sso.domainsPh':       [['de', 'en', 'pl', 'ru', 'zhCN']],
  'admin.users.invitePh':      [['cs', 'de', 'en', 'ru', 'zhCN']],
  'compose.bccPh':             [['de', 'en', 'pl', 'ru', 'zhCN']],
  'compose.ccPh':              [['de', 'en', 'pl', 'ru', 'zhCN']],
  'compose.toPh':              [['en', 'ru', 'zhCN']],

  // "Port" — universal technical term, same in de, en, fr
  'admin.accounts.imapPort':  [['cs', 'de', 'en', 'fr']],
  'admin.accounts.smtpPort':  [['cs', 'de', 'en', 'fr']],
  'admin.systemEmail.port':   [['cs', 'de', 'en', 'fr']],

  // "Signature" (en/fr) and "Firma" (es/it) — two separate legitimate groups
  'admin.accounts.signatureSection': [['en', 'fr'], ['es', 'it'], ['cs', 'pl']],
  'admin.aliases.signatureSection':  [['en', 'fr'], ['es', 'it'], ['cs', 'pl']],


  // "Layout" — international term, same in de, en, it
  'admin.appearance.layout': [['de', 'en', 'it']],

  // "Display" — typography term, same in en and it
  'admin.appearance.typographyDisplay': [['en', 'it']],

  // "Mono" — typography abbreviation, same in de, en, es, fr, it
  'admin.appearance.typographyMono': [['de', 'en', 'es', 'fr', 'it', 'pl']],

  // "Archive" — same spelling in en and fr
  'admin.folderMappings.archive': [['en', 'fr'], ['cs', 'de']],

  // "Spam / Junk" — "Spam" is a universal loanword, same in de and en
  'admin.folderMappings.spam': [['de', 'en']],

  // "QR code" — same in en and es; de "QR-Code", fr "code QR", it "codice QR", ru "QR-код", zhCN "QR码"
  'admin.security.qrCodeAlt': [['en', 'es']],

  // "Visita:" — "Visit:" translates identically in es and it (Romance languages)
  'admin.integrations.microsoft.deviceCodeVisit': [['es', 'it']],

  // "Notifications" — same spelling in en and fr
  'admin.notifications.title':  [['en', 'fr']],
  'admin.tabs.notifications':   [['en', 'fr']],

  // "Privacy" — international term, same in en and it
  'admin.privacy.title': [['en', 'it']],
  'admin.tabs.privacy':  [['en', 'it']],

  // "Header" — technical email term used as-is in de and en
  'admin.rules.fieldHeader': [['de', 'en']],

  // "Actions" / "Conditions" — French loanwords, same in en and fr
  'admin.rules.actionsLabel':    [['en', 'fr']],
  'admin.rules.conditionsLabel': [['en', 'fr']],

  // "De" — "From" translates identically in es and fr
  'admin.rules.fieldFrom': [['es', 'fr'], ['cs', 'pl']],
  'compose.from':          [['es', 'fr'], ['cs', 'pl']],

  // "contiene" / "Evento" / "Manualmente" — Romance languages share the same word
  'admin.rules.opContains':          [['es', 'it']],
  'admin.security.activityColEvent': [['es', 'it']],
  'admin.messageList.markReadManual': [['es', 'it']],

  // "Status" — same spelling in de and en
  'admin.security.activityColStatus': [['de', 'en']],

  // "Antispam" — same spelling in en/de/fr/es/it/cs; pl uses "Antyspam",
  // ru uses "Антиспам", zhCN uses "反垃圾邮件"
  'admin.rules.subTabAntispam': [['en', 'de', 'fr', 'es', 'it', 'cs']],

  // "ID client" — fr and it share the same OAuth term
  'admin.sso.clientId':   [['fr', 'it']],
  'admin.sso.clientIdPh': [['fr', 'it']],

  // "Scopes" — OAuth technical term, same in de and en
  'admin.sso.scopes': [['de', 'en']],

  // "Single Sign-On" — international term, same in de, en, it
  'admin.sso.title': [['de', 'en', 'it']],

  // "SSO" — acronym, same in de, en, es, fr, it, ru
  'admin.tabs.sso': [['cs', 'de', 'en', 'es', 'fr', 'it', 'pl', 'ru']],

  // "Telefon" / "Projekt" — established Polish/German technical loanwords
  'contacts.fields.phone': [['cs', 'de', 'pl']],
  // Established identical translations in the richer vCard contact form.
  'contacts.fields.address': [['de', 'fr']],
  'contacts.fields.categories': [['cs', 'pl']],
  'contacts.fields.role': [['cs', 'en']],
  'contacts.fields.url': [['de', 'en']],
  'todoist.project':       [['cs', 'de', 'pl']],

  // "Password" — international term, same in en and it
  'admin.systemEmail.password':      [['en', 'it']],
  'login.password':                  [['en', 'it']],

  // "Tema" — "Theme" translates identically in es and it
  'admin.tabs.theme': [['es', 'it']],

  // "Administration" — same spelling in de, en, fr
  'admin.tabs.groupAdmin': [['de', 'en', 'fr']],

  // "Admin" — used as-is in de, en, es, fr, it
  'admin.users.adminBadge': [['de', 'en', 'es', 'fr', 'it']],

  // "Error: {{message}}" — "Error" is the same word in en and es
  'common.error': [['en', 'es']],

  // "Cc" / "Bcc" — email header abbreviations used internationally
  'compose.cc':  [['de', 'en', 'es', 'fr', 'it']],
  'compose.bcc': [['de', 'en', 'it']],

  // "Normal" — loanword, same spelling in de, en, es, fr
  'compose.priorityNormal': [['de', 'en', 'es', 'fr']],

  // "{{count}} message(s)" — identical spelling in en and fr
  'thread.messages_one':   [['en', 'fr']],
  'thread.messages_other': [['en', 'fr']],

  // ── Contacts ───────────────────────────────────────────────────────────────
  // "auto" — universal technical loanword, same in all locales
  'contacts.auto': 'any',
  // "contacts" — same word in English and French
  'contacts.count': [['en', 'fr']],
  'contacts.title': [['en', 'fr'], ['cs', 'pl']],
  // "Email" — international term used as-is in en, es, it, ru, zhCN
  'contacts.fields.email': [['en', 'es', 'it', 'ru', 'zhCN'], ['cs', 'fr']],
  // "Notes" — same spelling in English and French
  'contacts.fields.notes': [['en', 'fr']],
  // "Organisation" — same spelling in German and French
  'contacts.fields.organization': [['de', 'fr']],
  // "Casa" — Spanish and Italian share the same word for "home"
  'contacts.emailTypes.home': [['es', 'it']],
  'contacts.phoneTypes.home': [['es', 'it']],
  // "Mobile" — same spelling in English, French, and Italian
  'contacts.phoneTypes.mobile': [['en', 'fr', 'it']],

  // ── MFA / 2FA ─────────────────────────────────────────────────────────────
  // "Optional" — same spelling in de and en
  'admin.security.mfaEnforcementOff': [['de', 'en']],
  // "Permanent" — same in en and fr; "Permanente" same in es and it
  'admin.security.mfaDeviceTrustForever': [['en', 'fr'], ['es', 'it']],
  // email placeholder — en and ru share same format
  'admin.security.recoveryEmailPh': [['en', 'ru', 'zhCN']],

  // ── Email categorization ───────────────────────────────────────────────────
  // URL placeholder — identical in all locales
  'admin.categories.urlSubPh': 'any',
  // "Primary" — "Principal" in both es and fr
  'messageList.categories.primary': [['es', 'fr']],
  // "Newsletter(s)" — en and fr both use "Newsletters"; de and it both use "Newsletter"
  'messageList.categories.newsletter': [['en', 'fr'], ['de', 'it'], ['cs', 'pl']],
  // "Promotions" — same spelling in en and fr
  'messageList.categories.promotion': [['en', 'fr']],
  // "Social" — international term used as-is in en, es, and it
  'messageList.categories.social': [['en', 'es', 'it']],

  // ── GTD ────────────────────────────────────────────────────────────────────
  // "GTD" — acronym (Getting Things Done), same in every locale
  'gtd.title': 'any',

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────
  // "GTD" — acronym group heading, same in every locale (like admin.categories.gtdReveal)
  'shortcuts.groups.gtd': 'any',
  // "Navigation" — spelled identically in de, en, fr (es "Navegación", it "Navigazione")
  'shortcuts.groups.navigation': [['de', 'en', 'fr']],

  // ── Todoist integration ────────────────────────────────────────────────────
  // "Todoist" — brand name, same in all locales
  'admin.integrations.todoist.title': 'any',
  // "Description" — same spelling in en and fr
  'todoist.description': [['en', 'fr']],
  // "Labels" — international loanword, same in de and en
  'todoist.labels': [['de', 'en']],
  // "Urgent" — same in en and fr; "Urgente" same in es and it (Romance languages)
  'todoist.priorityUrgent': [['en', 'fr'], ['es', 'it']],
  // "Alta" — "High" translates identically in es and it (Romance languages)
  'todoist.priorityHigh': [['es', 'it']],
  // "Media" — "Medium" translates identically in es and it (Romance languages)
  'todoist.priorityMedium': [['es', 'it']],

  // ── Czech ────────────────────────────────────────────────────────────────
  'admin.about.license': [['cs', 'fr']],
  'admin.ai.chatgptModel': [['cs', 'pl']],
  'admin.ai.model': [['cs', 'en']],
  'admin.appearance.typography': [['cs', 'de']],
  'admin.integrations.carddav.serverPh': 'any',
  // Standard email header abbreviation, matching compose.cc in these locales.
  'message.cc': [['de', 'en', 'es', 'fr', 'it']],
  // Established loanwords with identical spelling in these languages.
  'messageList.layout': [['de', 'en']],
  'messageList.menu': [['en', 'fr', 'it', 'pl']],
  'admin.messageList.markReadDelaySeconds': [['cs', 'pl']],
  'admin.messageList.markReadDelaySeconds_other': [['cs', 'pl']],
  'admin.tabs.categories': [['cs', 'pl']],
  'gtd.state.reference': [['cs', 'en']],
};

// Locale-specific plural forms are allowed per locale. A locale may add forms
// required by its Intl.PluralRules categories without forcing every other locale
// to carry unused keys. Existing locale files may also define their own forms.
const LOCALE_SPECIFIC_KEYS_BY_LOCALE = {
  cs: new Set([
    'message.attachment_few', 'message.attachment_many',
    'messageList.bulkDeleted.title_few', 'messageList.bulkDeleted.title_many',
    'messageList.bulkDeleted.failBody_few', 'messageList.bulkDeleted.failBody_many',
    'messageList.bulkMoved.title_few', 'messageList.bulkMoved.title_many',
    'messageList.bulkMoved.failBody_few', 'messageList.bulkMoved.failBody_many',
    'messageList.bulkArchived.title_few', 'messageList.bulkArchived.title_many',
    'messageList.bulkArchived.failBody_few', 'messageList.bulkArchived.failBody_many',
    'sidebar.hiddenFolders_few', 'sidebar.hiddenFolders_many',
    'admin.messageList.markReadDelaySeconds_one',
    'admin.messageList.markReadDelaySeconds_few',
    'admin.messageList.markReadDelaySeconds_many',
  ]),
  pl: new Set([
    'message.attachment_few', 'message.attachment_many',
    'messageList.bulkDeleted.title_few', 'messageList.bulkDeleted.title_many',
    'messageList.bulkDeleted.failBody_few', 'messageList.bulkDeleted.failBody_many',
    'messageList.bulkMoved.title_few', 'messageList.bulkMoved.title_many',
    'messageList.bulkMoved.failBody_few', 'messageList.bulkMoved.failBody_many',
    'messageList.bulkArchived.title_few', 'messageList.bulkArchived.title_many',
    'messageList.bulkArchived.failBody_few', 'messageList.bulkArchived.failBody_many',
    'sidebar.hiddenFolders_few', 'sidebar.hiddenFolders_many',
    'admin.messageList.markReadDelaySeconds_one',
    'admin.messageList.markReadDelaySeconds_few',
    'admin.messageList.markReadDelaySeconds_many',
  ]),
};
const LOCALE_SPECIFIC_KEYS = new Set(
  Object.values(LOCALE_SPECIFIC_KEYS_BY_LOCALE).flatMap(keys => [...keys]),
);

// Keys referenced dynamically (via a variable passed to t()) that cannot be
// found by a plain text search of the source. Add here to suppress false
// "unused key" failures.
const DYNAMIC_KEYS = new Set([
  // Legacy catalogs retain keys used by older account/calendar flows.
  'admin.accounts.editTitle',
  'calendar.allAccounts', 'calendar.calendarActions', 'calendar.changeColor',
  'calendar.chooseColor', 'calendar.confirmCalendarDelete', 'calendar.davAccessHint',
  'calendar.disableWriteBack', 'calendar.enableWriteBack', 'calendar.hide',
  'calendar.importDone', 'calendar.importProtected', 'calendar.nativeCalendarCheckOperation',
  'calendar.nativeCalendarCreate', 'calendar.nativeCalendarDelete', 'calendar.nativeCalendarDeleteConfirm',
  'calendar.nativeCalendarName', 'calendar.nativeCalendarOperationConfirmed',
  'calendar.nativeCalendarOperationPending', 'calendar.nativeCalendarReconsent',
  'calendar.noCalendarsDiscovered', 'calendar.rename', 'calendar.renamePrompt',
  'calendar.reset', 'calendar.searchSources', 'calendar.serviceDisabled', 'calendar.show',
  'calendar.sourceSyncInterval', 'calendar.sourceSyncMinutes', 'calendar.sourceSyncTimeout',
  'calendar.toggleGroup', 'calendar.providerSync', 'calendar.providerSyncDone', 'calendar.providerSyncPartial',
  // Legacy account/contact labels retained for older translated catalogs.
  'common.manage',
  'contacts.addressBooks.allVisible', 'contacts.addressBooks.clearAll',
  'contacts.addressBooks.displayedBooks', 'contacts.addressBooks.exportGoogle',
  'contacts.addressBooks.exportOutlook', 'contacts.addressBooks.hide',
  'contacts.addressBooks.importGoogle', 'contacts.addressBooks.importVCard',
  'contacts.addressBooks.lastSynced', 'contacts.addressBooks.show',
  'contacts.addressBooks.showAll',
  'contacts.booksManager.accountLabel', 'contacts.booksManager.back',
  'contacts.booksManager.contactsCount', 'contacts.booksManager.dangerZone',
  'contacts.booksManager.dav', 'contacts.booksManager.davProviderUnavailable',
  'contacts.booksManager.deleteBook', 'contacts.booksManager.deleteNotAllowed',
  'contacts.booksManager.effectiveAccess', 'contacts.booksManager.general',
  'contacts.booksManager.hidden', 'contacts.booksManager.hiddenBadge',
  'contacts.booksManager.importExport', 'contacts.booksManager.nameLabel',
  'contacts.booksManager.neverSynced', 'contacts.booksManager.providerLabel',
  'contacts.booksManager.readWrite', 'contacts.booksManager.selectBook',
  'contacts.booksManager.sourceAccess', 'contacts.booksManager.sourceDav',
  'contacts.booksManager.sourceGoogle', 'contacts.booksManager.sourceLabel',
  'contacts.booksManager.sourceLocal', 'contacts.booksManager.sourceMicrosoft',
  'contacts.booksManager.sources', 'contacts.booksManager.sourcesHint',
  'contacts.booksManager.sync', 'contacts.booksManager.syncNow',
  'contacts.booksManager.syncing', 'contacts.booksManager.title',
  'contacts.booksManager.userAccess', 'contacts.booksManager.userAccessSource',
  'contacts.booksManager.visibility', 'contacts.booksManager.visible',
  'contacts.booksManager.writeBack', 'providers.connectGoogleHint',
  'providers.connectMicrosoftHint',
  // Runtime i18next plural variants of the existing dynamically named counters.
  'conversation.attachmentCount_other',
  'conversation.conversationCount_other',
  'conversation.logicalCount_other',
  // The failing feature names the sentence: `providers.syncError.service.${feature}`.
  'providers.syncError.service.mail',
  'providers.syncError.service.calendar',
  'providers.syncError.service.contacts',
  // Settings -> Accounts: the setup hint is built from the provider name.
  'admin.accounts.addAccountFlow.microsoftNotConfigured',
  'admin.accounts.addAccountFlow.googleNotConfigured',
  // Calendar weekday labels and work-hours copy are selected from preference values.
  'calendar.day0', 'calendar.day1', 'calendar.day2', 'calendar.day3',
  'calendar.day4', 'calendar.day5', 'calendar.day6', 'calendar.workDays',
  'calendar.workHoursStart', 'calendar.workHoursEnd',
  // Calendar source categories are selected from provider/source kind.
  'calendar.sourceCategoryLocal', 'calendar.sourceCategoryExternal', 'calendar.sourceCategoryGoogle',
  'calendar.sourceCategoryMicrosoft', 'calendar.sourceCategorySystem',
  // t(tab.labelKey) — labelKey is a string property set in the TABS array
  'admin.tabs.accounts',
  'admin.tabs.rules',
  'admin.tabs.appearance',
  'admin.tabs.integrations',
  'admin.tabs.users',
  'admin.tabs.sso',
  'admin.tabs.security',
  'admin.tabs.notifications',
  'admin.tabs.shortcuts',
  'admin.tabs.about',
  'admin.tabs.categories',
  // t(group.labelKey) — labelKey is a string property set in the TAB_GROUPS array
  'admin.tabs.groupAccountMail',
  'admin.tabs.groupDisplay',
  'admin.tabs.groupSecurityIntegrations',
  'admin.tabs.groupAdmin',
  // t(`messageList.categories.${cat}`) — category tab labels referenced via template literal
  'messageList.categories.primary',
  'messageList.categories.newsletter',
  'messageList.categories.promotion',
  'messageList.categories.automated',
  'messageList.categories.social',
  // t(`gtd.state.${state}`) — GTD state labels referenced via template literal for
  // the merged-Waiting kind chip and the classify submenu (watch/delegated never
  // appear as literals; the other three do via the tab pills).
  'gtd.state.watch',
  'gtd.state.delegated',
  'conversation.apply',
  'conversation.accounts',
  'conversation.attachment',
  'conversation.logicalCount',
  'conversation.logicalCount_few',
  'conversation.logicalCount_many',
  'conversation.logicalCount_one',
  'conversation.attachmentCount_few',
  'conversation.attachmentCount_many',
  'conversation.attachmentCount_one',
  'conversation.automatedSeries',
  'conversation.confirmArchiveBody',
  'conversation.confirmArchiveTitle',
  'conversation.confirmDeleteBody',
  'conversation.confirmDeleteTitle',
  'conversation.confirmMoveBody',
  'conversation.confirmMoveTitle',
  'conversation.conversationCount_few',
  'conversation.conversationCount_many',
  'conversation.conversationCount_one',
  'conversation.copyDetails',
  'conversation.copyUsed',
  'conversation.diagnosticsConfidence',
  'conversation.diagnosticsCopyCount',
  'conversation.diagnosticsKind',
  'conversation.diagnosticsLogicalMessages',
  'conversation.diagnosticsNoOverrides',
  'conversation.diagnosticsNone',
  'conversation.diagnosticsOverrides',
  'conversation.diagnosticsParent',
  'conversation.diagnosticsThreadingReason',
  'conversation.downloadAttachment',
  'conversation.hideQuotedText',
  'conversation.keyboardHint',
  'conversation.locked',
  'conversation.mergeInto',
  'conversation.noBody',
  'conversation.read',
  'conversation.rebuildConversations',
  'conversation.rebuildDryRun',
  'conversation.scopeThisAccount',
  'conversation.scrollToMessage',
  'conversation.seriesOff',
  'conversation.seriesSmart',
  'conversation.seriesStrict',
  'conversation.showQuotedText',
  'conversation.subject',
  'conversation.threadingDiagnostics',
  'conversation.unlocked',
]);

// JSX attribute names whose values must never be plain strings — always t().
const I18N_ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];

// Plain strings that are intentionally NOT translated (technical terms,
// brand names, format placeholders). Add with a comment explaining why.
const HARDCODED_OK = new Set([
  // CSS/DOM placeholder for a variable-name input field — not a sentence
  'value',
  // Tooltip label for a rich-text editor colour input — purely visual affordance,
  // identical concept in all languages
  'Emoji',
  // Inboxora is the product name, retained identically in every locale.
  'Inboxora',
  // Email header labels inside the handlePrint() HTML template literal —
  // translating them requires passing t() results into the template string
  'From:', 'Date:',
  // Standard email forwarding header used internationally (RFC convention)
  '---------- Forwarded message ----------',
  // Search-syntax example shown inside a <code> tag — demonstrating format, not UI text
  'from:amazon invoice',
  // Beta badge label — universally understood technical term, same in all languages
  'BETA',
]);

// Matches: someAttr="string value" (not someAttr={...})
const attrStringRe = new RegExp(
  String.raw`\b(${I18N_ATTRS.join('|')})="([^"]+)"`, 'g'
);

// Matches text directly between a closing > and an opening </ on the same line,
// (i.e. a JSX text node immediately before a closing tag). Using </ rather than <
// avoids false positives from JS arrow functions (=>) and comparison operators (<=).
const textNodeRe = />([^<>{}]+)<\//g;

function looksLikeUserText(str: string): boolean {
  const s = str.trim();
  if (s.length < 4) return false;
  if (!/[a-zA-Z]/.test(s)) return false;
  if (/^https?:\/\//.test(s)) return false;         // URL
  if (/^[a-z][a-z0-9_-]*$/.test(s)) return false;  // all-lowercase identifier
  if (/^\d/.test(s)) return false;                   // starts with digit
  if (/[()]/.test(s)) return false;                  // parenthesised (SMTP options, JS calls)
  if (/\|\||&&/.test(s)) return false;               // JS logical operators
  // flag if multiword OR starts with uppercase (sentence / proper label)
  return s.includes(' ') || /^[A-Z]/.test(s);
}

function scanHardcodedStrings() {
  const srcRoot = resolve(dir, '../..');
  const violations: unknown[] = [];

  function walk(d: string) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        if (full === dir) continue; // skip locales/
        // Never lint dependency or build output — only first-party source.
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
        walk(full);
      } else if (entry.name.endsWith('.tsx')) {
        const lines = readFileSync(full, 'utf8').split('\n');
        const rel = full.replace(srcRoot + '/', '');
        lines.forEach((line, i) => {
          const stripped = line.replace(/^\s*\/\/.*$/, ''); // skip full-line comments

          // A) JSX attribute values
          for (const m of stripped.matchAll(attrStringRe)) {
            const val = m[2];
            if (looksLikeUserText(val) && !HARDCODED_OK.has(val)) {
              violations.push(`  ${rel}:${i + 1}  ${m[1]}="${val}"`);
            }
          }

          // B) JSX text nodes
          for (const m of stripped.matchAll(textNodeRe)) {
            const val = m[1].trim();
            if (looksLikeUserText(val) && !HARDCODED_OK.has(val)) {
              violations.push(`  ${rel}:${i + 1}  text: "${val}"`);
            }
          }
        });
      }
    }
  }
  walk(srcRoot);
  return violations;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function flatten(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object') {
      Object.assign(out, flatten(v as Record<string, unknown>, path));
    } else {
      out[path] = String(v);
    }
  }
  return out;
}

function loadLocales() {
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  const locales: Record<string, Record<string, string>> = {};
  for (const file of files) {
    const lang = file.replace('.json', '');
    locales[lang] = flatten(JSON.parse(readFileSync(join(dir, file), 'utf8')));
  }
  return locales;
}

// i18next resolves t('base', { count }) to base_one / base_other at runtime.
// Strip known plural suffixes before searching — if the base key is in the
// source the plural form is considered referenced.
const PLURAL_SUFFIXES = ['_zero', '_one', '_two', '_few', '_many', '_other'];
function baseKey(key: string) {
  for (const s of PLURAL_SUFFIXES) {
    if (key.endsWith(s)) return key.slice(0, -s.length);
  }
  return key;
}

function loadSourceText() {
  const srcRoot = resolve(dir, '../..');
  const out: unknown[] = [];
  function walk(d: string) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        if (full === dir) continue; // skip locales/
        // Never lint dependency or build output — only first-party source.
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
        walk(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        out.push(readFileSync(full, 'utf8'));
      }
    }
  }
  walk(srcRoot);
  return out.join('\n');
}

function loadLiteralSourceTranslationKeys(prefix: string) {
  const srcRoot = resolve(dir, '../..');
  const keys = new Set<string>();

  function walk(d: string) {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        if (full === dir) continue; // skip locales/
        // Never lint dependency or build output — only first-party source.
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
        walk(full);
      } else if (
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))
        && !entry.name.includes('.test.')
      ) {
        const source = readFileSync(full, 'utf8');
        for (const key of auditSource(full, source).keys) {
          if (key.startsWith(prefix)) keys.add(key);
        }
      }
    }
  }

  walk(srcRoot);
  return [...keys].sort();
}

function isAllowedPair(key: string, lang1: string, lang2: string): boolean {
  const rule = SAME_VALUE_ALLOWED[key];
  if (!rule) return false;
  if (rule === 'any') return true;
  return rule.some(group => group.includes(lang1) && group.includes(lang2));
}

// ── tests ─────────────────────────────────────────────────────────────────────

const locales: Record<string, Record<string, string>> = loadLocales();
const langs = Object.keys(locales).sort();
const allKeys = [...new Set(langs.flatMap(l => Object.keys(locales[l])))].filter(k => !LOCALE_SPECIFIC_KEYS.has(k)).sort();

describe('i18n locale files', () => {

  it('keeps non-empty values and valid interpolation contracts in every locale', () => {
    const failures: string[] = [];
    for (const lang of langs) {
      for (const [key, value] of Object.entries(locales[lang])) {
        if (typeof value !== 'string' || !value.trim()) { failures.push(`${lang}:${key}: empty translation`); continue; }
        try {
          const actual = interpolationVariables(value);
          const reference = locales.en[key] ?? locales.en[`${baseKey(key)}_other`];
          if (reference === undefined) continue; // locale-specific plural keys are checked against their English base where available
          const expected = interpolationVariables(reference);
          // Czech/Polish bulk-failure few/many forms state the count explicitly;
          // the generic English wording does not. All three callers pass count.
          if (['cs', 'pl'].includes(lang) && /^messageList\.bulk(?:Deleted|Moved|Archived)\.failBody_(?:few|many)$/.test(key) && expected.length === 0) expected.push('count');
          if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${lang}:${key}: expected ${expected.join(',')}; got ${actual.join(',')}`);
        } catch (error) { failures.push(`${lang}:${key}: ${String(error)}`); }
      }
    }
    assert.deepEqual(failures, [], `Invalid translation contracts:\n${failures.join('\n')}`);
  });

  it('translates the mobile calendar navigation setting in every locale', () => {
    for (const lang of langs) {
      for (const key of ['admin.appearance.mobileNavigation', 'admin.appearance.navigationTop', 'admin.appearance.navigationBottom']) {
        assert.equal(typeof locales[lang][key], 'string', `${lang} is missing ${key}`);
        assert.notEqual(locales[lang][key], '', `${lang} has empty ${key}`);
      }
    }
  });

  it('places sender favicon setting copy under the admin message-list namespace', () => {
    const keys = [
      'senderFavicons',
      'senderFaviconsDesc',
      'senderFaviconsSaveError',
    ];
    for (const lang of langs) {
      for (const key of keys) {
        assert.equal(typeof locales[lang][`admin.messageList.${key}`], 'string',
          `${lang} is missing admin.messageList.${key}`);
        assert.equal(locales[lang][`messageList.${key}`], undefined,
          `${lang} has misplaced messageList.${key}`);
      }
    }
  });

  describe('source coverage — every key must be referenced in the source', () => {
    it('no unused keys', () => {
      const source = loadSourceText();
      const unused = allKeys.filter(k => !DYNAMIC_KEYS.has(k) && !source.includes(baseKey(k)));
      for (const [owner, keys] of Object.entries(LOCALE_SPECIFIC_KEYS_BY_LOCALE)) {
        for (const key of keys) {
          assert.equal(typeof locales[owner]?.[key], 'string', `${owner} is missing locale-specific key ${key}`);
          assert.notEqual(locales[owner][key], '', `${owner} locale-specific key ${key} is empty`);
          assert.equal(source.includes(baseKey(key)), true, `locale-specific key ${key} is not referenced via its base key`);
        }
      }
      assert.equal(unused.length, 0,
        `Unused keys (remove from all locale files or add to DYNAMIC_KEYS if referenced dynamically):\n${unused.map(k => `  - ${k}`).join('\n')}`);
    });

    it('every literal source translation key exists in every locale', () => {
      const sourceKeys = loadLiteralSourceTranslationKeys('');
      const missing: unknown[] = [];
      for (const lang of langs) {
        const present = new Set(Object.keys(locales[lang]));
        for (const key of sourceKeys) {
          const hasKey = present.has(key)
            || PLURAL_SUFFIXES.some(suffix => present.has(`${key}${suffix}`));
          if (!hasKey) missing.push(`  - ${lang}: ${key}`);
        }
      }
      assert.equal(missing.length, 0,
        `Literal source translation keys missing from locale files:\n${missing.join('\n')}`);
    });
  });

  describe('key coverage — every key must appear in every locale', () => {
    for (const lang of langs) {
      it(`${lang} has no missing keys`, () => {
        const present = new Set(Object.keys(locales[lang]));
        const missing = allKeys.filter(k => !present.has(k));
        assert.equal(missing.length, 0,
          `Missing keys:\n${missing.map(k => `  - ${k}`).join('\n')}`);
      });
    }
  });

  describe('value uniqueness — no unlisted locale pair should share a value for the same key', () => {
    for (const key of allKeys) {
      it(key, () => {
        // group languages by value
        const valueToLangs = new Map();
        for (const lang of langs) {
          const val = locales[lang]?.[key];
          if (val === undefined) continue;
          if (!valueToLangs.has(val)) valueToLangs.set(val, []);
          valueToLangs.get(val).push(lang);
        }

        const violations: unknown[] = [];
        for (const [val, langsWithVal] of valueToLangs) {
          if (langsWithVal.length < 2) continue;
          for (let i = 0; i < langsWithVal.length; i++) {
            for (let j = i + 1; j < langsWithVal.length; j++) {
              const [l1, l2] = [langsWithVal[i], langsWithVal[j]];
              if (!isAllowedPair(key, l1, l2)) {
                violations.push(`  ${l1} = ${l2}: ${JSON.stringify(val)}`);
              }
            }
          }
        }

        assert.equal(violations.length, 0,
          `Unexpected duplicate values (add to SAME_VALUE_ALLOWED if intentional):\n${violations.join('\n')}`);
      });
    }
  });

  describe('hardcoded strings — user-visible text must go through t()', () => {
    it('no hardcoded user-facing strings', () => {
      const violations = scanHardcodedStrings();
      assert.equal(violations.length, 0,
        `Hardcoded strings found (wrap in t() and add a locale key, or add to HARDCODED_OK if intentional):\n${violations.join('\n')}`);
    });
  });

});

describe('Plural translations without English fallback', () => {
  for (const lang of langs) {
    it(`${lang} resolves every plural message for representative counts`, async () => {
      const instance = i18next.createInstance();
      await instance.init({ lng: lang, fallbackLng: false, resources: { [lang]: { translation: JSON.parse(readFileSync(join(dir, `${lang}.json`), 'utf8')) } }, interpolation: { escapeValue: false } });
      const bases = new Set(Object.keys(locales[lang]).filter(key => baseKey(key) !== key).map(baseKey));
      const failures: string[] = [];
      for (const key of bases) {
        const sample = locales[lang][`${key}_other`] ?? locales[lang][`${key}_one`];
        if (!sample) continue;
        const variables = Object.fromEntries(interpolationVariables(sample).map(variable => [variable, 'example']));
        for (const count of [0, 1, 2, 5, 21, 1.5, 1_000_000]) {
          const result = instance.t(key, { ...variables, count });
          if (result === key || typeof result !== 'string' || !result.trim() || result.includes('{{')) failures.push(`${lang}:${key} count=${count}: ${result}`);
        }
      }
      assert.deepEqual(failures, [], `Incomplete plural messages:\n${failures.join('\n')}`);
    });
  }
});

describe('Polish plural resolution', () => {
  it('selects one/few/many forms for representative Polish counts', async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'pl',
      fallbackLng: false,
      resources: {
        pl: { translation: JSON.parse(readFileSync(join(dir, 'pl.json'), 'utf8')) },
      },
      interpolation: { escapeValue: false },
    });

    const expected = new Map([
      [1, '1 załącznik'],
      [2, '2 załączniki'],
      [5, '5 załączników'],
      [21, '21 załączników'],
      [22, '22 załączniki'],
      [25, '25 załączników'],
      [101, '101 załączników'],
      [102, '102 załączniki'],
      [111, '111 załączników'],
    ]);

    for (const [count, value] of expected) {
      assert.equal(instance.t('message.attachment', { count }), value, `count=${count}`);
    }
  });
});

describe('Czech plural resolution', () => {
  it('selects one/few/other forms for representative Czech counts', async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'cs',
      fallbackLng: false,
      resources: {
        cs: { translation: JSON.parse(readFileSync(join(dir, 'cs.json'), 'utf8')) },
      },
      interpolation: { escapeValue: false },
    });

    const expected = new Map([
      [1, '1 příloha'],
      [2, '2 přílohy'],
      [4, '4 přílohy'],
      [5, '5 příloh'],
      [21, '21 příloh'],
      [22, '22 příloh'],
      [101, '101 příloh'],
    ]);

    for (const [count, value] of expected) {
      assert.equal(instance.t('message.attachment', { count }), value, `count=${count}`);
    }
  });
});
