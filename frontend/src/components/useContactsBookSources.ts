import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../utils/api.ts';
import { useStore } from '../store/index.ts';
import type { CollectionDeletionCapability } from './collectionDeletionModel.ts';

/** The per-address-book DAV sharing mode. */
export type AddressBookDavMode = 'off' | 'read_only' | 'read_write';

export function addressBookDavModeOf(value: unknown): AddressBookDavMode {
  return value === 'off' || value === 'read_only' || value === 'read_write' ? value : 'read_write';
}

/** An address book as the contacts API returns it. */
export interface AddressBookRow {
  deletion?: CollectionDeletionCapability | null;
  id: string;
  name?: string | null;
  /**
   * The pulled collection this book belongs to, when it has one, and the server's verdict on whether the
   * book currently accepts a write. Both come from the same capability model the calendars use, so the
   * write-back switch is addressed and labelled the same way in both places.
   */
  collection_id?: string | null;
  connection_id?: string | null;
  provider?: 'google' | 'microsoft' | null;
  account_id?: string | null;
  account_email?: string | null;
  account_name?: string | null;
  dav_source_id?: string | null;
  source_label?: string | null;
  source_url?: string | null;
  source_username?: string | null;
  source_connection_id?: string | null;
  contact_count?: number | null;
  read_only?: boolean;
  source?: string | null;
  visible?: boolean;
  [key: string]: unknown;
}

/** The provider contact status the sync controls read (no credential is exposed). */
export interface ProviderContactsStatus {
  configured?: boolean;
  connected?: boolean;
  connections?: number;
  books?: Array<{ addressBookId: string; contactCount?: number; lastSyncedAt?: string | null; lastErrorCode?: string | null; lastErrorAt?: string | null }>;
}

/** The CardDAV source's own state, shown on DAV books and the DAV sync control. */
export interface DavContactsStatus {
  connected?: boolean;
  lastSyncAt?: string | null;
  errorCode?: string | null;
}

export type ContactsProvider = 'google' | 'microsoft' | 'dav';

const PROVIDERS: readonly ContactsProvider[] = ['google', 'microsoft', 'dav'];

interface UseContactsBookSourcesOptions {
  authEpoch: number;
  /** The books manager asks for deletion capabilities; the plain list does not. */
  includeDeletionCapabilities: boolean;
  /** Mirrors the settings surface's change broadcast after a book list refresh. */
  onBooksChanged?: () => void;
}

/**
 * Owns the address-book list and the provider status shown beside it.
 *
 * The panel used to reload all four endpoints after every mutation. Each source
 * is now refreshed only when it can have changed: the book list after a book
 * mutation or event, a provider's status after that provider's sync. Requests
 * stay generation-guarded so a late response cannot overwrite a newer one or a
 * later login.
 */
export function useContactsBookSources({ authEpoch, includeDeletionCapabilities, onBooksChanged }: UseContactsBookSourcesOptions) {
  const [addressBooks, setAddressBooks] = useState<AddressBookRow[]>([]);
  const [booksLoaded, setBooksLoaded] = useState(false);
  const [googleContacts, setGoogleContacts] = useState<ProviderContactsStatus | null>(null);
  const [microsoftContacts, setMicrosoftContacts] = useState<ProviderContactsStatus | null>(null);
  const [davStatus, setDavStatus] = useState<DavContactsStatus | null>(null);
  const listGeneration = useRef(0);
  const googleGeneration = useRef(0);
  const microsoftGeneration = useRef(0);
  const davGeneration = useRef(0);
  const booksChanged = useRef(onBooksChanged);
  useEffect(() => { booksChanged.current = onBooksChanged; }, [onBooksChanged]);

  useEffect(() => {
    setAddressBooks([]);
    setBooksLoaded(false);
    setGoogleContacts(null);
    setMicrosoftContacts(null);
    setDavStatus(null);
    return () => {
      // A response from this epoch must never land in the next one.
      listGeneration.current += 1;
      googleGeneration.current += 1;
      microsoftGeneration.current += 1;
      davGeneration.current += 1;
    };
  }, [authEpoch]);

  const providerGeneration = (provider: ContactsProvider) =>
    provider === 'google' ? googleGeneration : provider === 'microsoft' ? microsoftGeneration : davGeneration;

  const refreshBooks = useCallback(async () => {
    if (useStore.getState().authEpoch !== authEpoch) return;
    const generation = ++listGeneration.current;
    const response = await api.addressBooks.list({ includeDeletionCapabilities });
    if (generation !== listGeneration.current || useStore.getState().authEpoch !== authEpoch) return;
    const books = (response as { addressBooks?: unknown } | null)?.addressBooks;
    // Older servers and test fixtures may not expose address books yet. Contacts
    // must remain usable while the client and API roll out independently.
    setAddressBooks(Array.isArray(books) ? books as AddressBookRow[] : []);
    setBooksLoaded(true);
    booksChanged.current?.();
  }, [authEpoch, includeDeletionCapabilities]);

  const refreshProviderStatus = useCallback(async (providers: readonly ContactsProvider[] = PROVIDERS) => {
    if (useStore.getState().authEpoch !== authEpoch) return;
    await Promise.all(providers.map(async provider => {
      const generationRef = providerGeneration(provider);
      const generation = ++generationRef.current;
      // A server without a provider adapter must not break the address books.
      let value: unknown;
      try {
        value = provider === 'google'
          ? await api.googleContacts.status()
          : provider === 'microsoft'
            ? await api.microsoftContacts.status()
            : await api.carddav.status();
      } catch { value = null; }
      if (generation !== generationRef.current || useStore.getState().authEpoch !== authEpoch) return;
      if (provider === 'google') setGoogleContacts(value as ProviderContactsStatus | null);
      else if (provider === 'microsoft') setMicrosoftContacts(value as ProviderContactsStatus | null);
      else setDavStatus(value as DavContactsStatus | null);
    }));
  }, [authEpoch]);

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshBooks(), refreshProviderStatus()]);
  }, [refreshBooks, refreshProviderStatus]);

  // Book mutations change the list (names, counts, capabilities), never the
  // provider connection status, so they share one scoped refresh.
  const createBook = useCallback(async (name: string) => {
    const book = await api.addressBooks.create(name) as AddressBookRow;
    await refreshBooks();
    return book;
  }, [refreshBooks]);

  const renameBook = useCallback(async (id: string, data: { name: string; davMode?: AddressBookDavMode }) => {
    await api.addressBooks.update(id, data);
    await refreshBooks();
  }, [refreshBooks]);

  const setBookVisibility = useCallback(async (id: string, visible: boolean) => {
    await api.addressBooks.update(id, { visible });
    await refreshBooks();
  }, [refreshBooks]);

  const setBookWriteBack = useCallback(async (collectionId: string, readOnly: boolean) => {
    await api.setCollectionWriteBack(collectionId, readOnly);
    await refreshBooks();
  }, [refreshBooks]);

  const setBookDavMode = useCallback(async (id: string, davMode: AddressBookDavMode) => {
    await api.addressBooks.update(id, { davMode });
    await refreshBooks();
  }, [refreshBooks]);

  const removeBook = useCallback(async (id: string) => {
    await api.addressBooks.remove(id);
    await refreshBooks();
  }, [refreshBooks]);

  return {
    addressBooks, setAddressBooks, booksLoaded,
    googleContacts, microsoftContacts, davStatus,
    refreshBooks, refreshProviderStatus, refreshAll,
    createBook, renameBook, setBookVisibility, setBookWriteBack, setBookDavMode, removeBook,
  };
}
