import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

describe('mobile Contacts navigation contract', () => {
  it('makes Contacts a drawer destination and closes the drawer when selected', async () => {
    const sidebar = await readFile(new URL('./Sidebar.tsx', import.meta.url), 'utf8');

    assert.match(sidebar, /testId="contacts-nav-mobile"/);
    assert.match(sidebar, /\{isMobile && \(/);
    assert.match(sidebar, /onClick=\{\(\) => \{\s*setShowContacts\(true\);\s*setMobileSidebarOpen\(false\);\s*\}\}/);
  });

  it('renders ContactsPage in the mobile content area when Contacts is active', async () => {
    const mailApp = await readFile(new URL('./MailApp.tsx', import.meta.url), 'utf8');
    const mobileStart = mailApp.indexOf('{isMobile ? (');
    const desktopStart = mailApp.indexOf(') : (', mobileStart);
    const mobileLayout = mailApp.slice(mobileStart, desktopStart);

    assert.match(mobileLayout, /showContacts && <div data-testid="mobile-contacts-page"/);
    assert.match(mobileLayout, /<Suspense fallback=\{lazyFallback\}><ContactsPage isActive=\{showContacts\} \/><\/Suspense>/);
  });

  it('keeps the global drawer reachable from the shared mobile top bar', async () => {
    const mailApp = await readFile(new URL('./MailApp.tsx', import.meta.url), 'utf8');
    const contacts = await readFile(new URL('./ContactsPage.tsx', import.meta.url), 'utf8');

    assert.match(mailApp, /data-testid="mobile-topbar"/);
    assert.match(mailApp, /onMenu={\(\) => setMobileSidebarOpen\(true\)}/);
    assert.doesNotMatch(contacts, /data-testid="mobile-primary-nav"/);
    assert.doesNotMatch(contacts, /data-testid="contacts-mobile-menu"/);
  });});

describe('mobile Calendar navigation contract', () => {
  it('makes Calendar a drawer destination and closes the drawer when selected', async () => {
    const sidebar = await readFile(new URL('./Sidebar.tsx', import.meta.url), 'utf8');

    assert.match(sidebar, /testId="calendar-nav-mobile"/);
    assert.match(sidebar, /onClick=\{\(\) => \{\s*setShowCalendar\(true\);\s*setMobileSidebarOpen\(false\);\s*\}\}/);
  });

  it('renders CalendarPage in the mobile content area and hides mail views while active', async () => {
    const mailApp = await readFile(new URL('./MailApp.tsx', import.meta.url), 'utf8');
    const mobileStart = mailApp.indexOf('{isMobile ? (');
    const desktopStart = mailApp.indexOf(') : (', mobileStart);
    const mobileLayout = mailApp.slice(mobileStart, desktopStart);

    assert.match(mobileLayout, /data-testid="mobile-calendar-page"/);
    assert.match(mobileLayout, /showCalendar && <div data-testid="mobile-calendar-page"/);
    assert.match(mobileLayout, /<Suspense fallback=\{lazyFallback\}><CalendarPage isActive=\{showCalendar\} \/><\/Suspense>/);
    assert.match(mobileLayout, /!showContacts && !showCalendar && !showScheduled && !selectedMessageId/);
  });

  it('uses the shared module header without a redundant Back control', async () => {
    const calendar = await readFile(new URL('./CalendarPage.tsx', import.meta.url), 'utf8');

    assert.doesNotMatch(calendar, /data-testid="calendar-mobile-back"/);
    assert.match(calendar, /MobileModuleHeader/);
  });

});

describe('mobile mail header contract', () => {
  it('keeps Contacts out of the top mail toolbar while retaining drawer navigation', async () => {
    const messageList = await readFile(new URL('./MessageList.tsx', import.meta.url), 'utf8');
    const sidebar = await readFile(new URL('./Sidebar.tsx', import.meta.url), 'utf8');

    assert.doesNotMatch(messageList, /\/\* Contacts \*\/[\s\S]*?\{\/\* Select \/ Cancel/);
    assert.match(sidebar, /testId="contacts-nav-mobile"/);
  });
});

describe('mobile message reader Back contract', () => {
  it('does not let a reader Back button mutate browser history directly', async () => {
    const messagePane = await readFile(new URL('./MessagePane.tsx', import.meta.url), 'utf8');

    assert.doesNotMatch(messagePane, /onClick=\{\(\) => history\.back\(\)\}/);
  });
});

describe('mobile profile editing contract', () => {
  it('renders ProfileModal outside the translated mobile drawer', async () => {
    const mailApp = await readFile(new URL('./MailApp.tsx', import.meta.url), 'utf8');

    assert.match(mailApp, /import ProfileModal from '\.\/ProfileModal\.tsx';/);
    // Stable callbacks keep the memoized Sidebar from re-rendering on every MailApp render.
    assert.match(mailApp, /const openMobileProfile = useCallback\(\(\) => setMobileProfileOpen\(true\), \[\]\);/);
    assert.match(mailApp, /const closeMobileProfile = useCallback\(\(\) => setMobileProfileOpen\(false\), \[\]\);/);
    assert.match(mailApp, /<Sidebar onEditProfile=\{openMobileProfile\} \/>/);
    assert.match(mailApp, /\{mobileProfileOpen && <ProfileModal onClose=\{closeMobileProfile\} \/>\}/);
  });
});
