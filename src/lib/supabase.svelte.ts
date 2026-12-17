import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config';
import { deckStore } from './storage.svelte';
import { bankStore } from './bankStorage.svelte';
import { toastStore } from './toast.svelte';
import { i18n } from './i18n.svelte';
import type { Deck, QuestionBank, QuestionBankStats } from './types';

const isConfigured = SUPABASE_URL !== "" && SUPABASE_ANON_KEY !== "";
export const supabase = isConfigured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

// Svelte 5 reactive states
let userState = $state<any>(null);
let loadingState = $state<boolean>(true);
let syncLoadingState = $state<boolean>(false);
let autoSyncState = $state<boolean>(true);
let lastSyncedState = $state<string>(
  typeof localStorage !== 'undefined' ? localStorage.getItem('studycard_lastsynced') || '' : ''
);

// Serialize all sync operations so concurrent calls can never overwrite newer state
let syncChain: Promise<void> = Promise.resolve();
let isApplyingRemote = false;
let hasInitializedSession = false;
let isAuthActionInFlight = false;

function enqueueSync<T>(task: () => Promise<T>): Promise<T> {
  const result = syncChain.then(task, task);
  syncChain = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function updateLastSynced() {
  lastSyncedState = new Date().toLocaleString();
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('studycard_lastsynced', lastSyncedState);
  }
}

if (supabase) {
  // Listen to auth changes (supabase-js v2 emits INITIAL_SESSION immediately on subscribe)
  supabase.auth.onAuthStateChange((event, session) => {
    const prevUserId = userState?.id || null;
    userState = session?.user || null;
    loadingState = false;

    const hasUser = !!session?.user;
    deckStore.isCloud = hasUser;
    bankStore.isCloud = hasUser;

    if (!hasUser) {
      hasInitializedSession = false;
      return;
    }

    if (event === 'INITIAL_SESSION' && !hasInitializedSession) {
      hasInitializedSession = true;
      // Already logged in on app startup: pull authoritative cloud state without resurrecting defaults
      enqueueSync(() => pullInternal(true, true));
    } else if (event === 'SIGNED_IN' && !isAuthActionInFlight && prevUserId !== session.user.id) {
      hasInitializedSession = true;
      // Newly signed in outside explicit signIn/signUp: merge any offline guest edits with cloud data
      enqueueSync(() => syncMergeInternal(true, false));
    }
  });
} else {
  loadingState = false;
}

// Convert username to studycard.com email
function toEmail(username: string): string {
  return username.trim().toLowerCase() + "@studycard.com";
}

// Extract username from email
export function getUsername(email: string | undefined): string {
  if (!email) return '';
  return email.split('@')[0];
}

function triggerAutoSync() {
  if (isApplyingRemote || !isConfigured || !autoSyncState || !userState || !supabase) return;
  const userId = userState.id;

  enqueueSync(async () => {
    if (!supabase || !userState || userState.id !== userId) return;
    const { error } = await supabase
      .from('studycard_sync')
      .upsert({
        user_id: userId,
        decks: deckStore.decks,
        banks: bankStore.banks,
        stats: bankStore.stats,
        updated_at: new Date().toISOString()
      });

    if (error) {
      console.error('Auto-sync failed:', error);
      toastStore.show(i18n.t('syncFailed') + ': ' + error.message, 'error');
    } else {
      updateLastSynced();
    }
  });
}

// Register store listeners for auto sync
deckStore.onStoreChange(() => triggerAutoSync());
bankStore.onStoreChange(() => triggerAutoSync());

export const supabaseService = {
  get isConfigured() {
    return isConfigured;
  },

  get user() {
    return userState;
  },

  get loading() {
    return loadingState;
  },

  get syncLoading() {
    return syncLoadingState;
  },

  get autoSync() {
    return true;
  },

  set autoSync(_value: boolean) {
    // Sync is always automatic and cannot be disabled
  },

  get lastSynced() {
    return lastSyncedState;
  },

  async signUp(username: string, password: string) {
    if (!isConfigured || !supabase) return { error: "Database not configured" };
    loadingState = true;
    isAuthActionInFlight = true;
    try {
      const email = toEmail(username);
      const { data, error } = await supabase.auth.signUp({
        email,
        password
      });
      if (error) {
        return { error: error.message };
      }

      // If auto-confirm didn't immediately return a session, sign in explicitly
      if (!data.session) {
        const signInRes = await supabase.auth.signInWithPassword({ email, password });
        if (signInRes.error) {
          return { error: signInRes.error.message };
        }
        userState = signInRes.data.user;
      } else {
        userState = data.user;
      }

      deckStore.isCloud = true;
      bankStore.isCloud = true;
      hasInitializedSession = true;
    } finally {
      isAuthActionInFlight = false;
      loadingState = false;
    }

    const ok = await enqueueSync(() => syncMergeInternal(true, false));
    return { success: true, synced: ok };
  },

  async signIn(username: string, password: string) {
    if (!isConfigured || !supabase) return { error: "Database not configured" };
    loadingState = true;
    isAuthActionInFlight = true;
    try {
      const email = toEmail(username);
      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password
      });
      if (error) {
        return { error: error.message };
      }

      userState = data.user;
      deckStore.isCloud = true;
      bankStore.isCloud = true;
      hasInitializedSession = true;
    } finally {
      isAuthActionInFlight = false;
      loadingState = false;
    }

    const ok = await enqueueSync(() => syncMergeInternal(true, false));
    return { success: true, synced: ok };
  },

  async signOut() {
    if (!supabase) return;
    loadingState = true;
    // Wait for any pending auto-sync writes before signing out
    await syncChain;
    await supabase.auth.signOut();

    isApplyingRemote = true;
    try {
      userState = null;
      hasInitializedSession = false;

      // Reset cloud status and restore clean default data locally
      deckStore.isCloud = false;
      bankStore.isCloud = false;
      deckStore.resetDecks();
      bankStore.resetBanks();

      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('studycard_lastsynced');
      }
      lastSyncedState = '';
    } finally {
      isApplyingRemote = false;
      loadingState = false;
    }
    toastStore.show(i18n.t('logout'), 'success');
  },

  async push() {
    return enqueueSync(() => pushInternal(false));
  },

  async pull() {
    return enqueueSync(() => pullInternal(false, false));
  },

  async merge(silent = false) {
    return enqueueSync(() => syncMergeInternal(silent, true));
  }
};

function mergeDecks(local: Deck[], remote: Deck[]): Deck[] {
  const merged = [...remote];
  for (const lDeck of local) {
    const rDeckIdx = merged.findIndex(d => d.id === lDeck.id);
    if (rDeckIdx === -1) {
      merged.push(lDeck);
    } else {
      const rDeck = merged[rDeckIdx];
      const mergedCards = [...rDeck.cards];
      for (const lCard of lDeck.cards) {
        if (!mergedCards.some(c => c.id === lCard.id)) {
          mergedCards.push(lCard);
        }
      }
      merged[rDeckIdx] = { ...rDeck, cards: mergedCards };
    }
  }
  return merged;
}

function mergeBanks(local: QuestionBank[], remote: QuestionBank[]): QuestionBank[] {
  const merged = [...remote];
  for (const lBank of local) {
    const rBankIdx = merged.findIndex(b => b.id === lBank.id);
    if (rBankIdx === -1) {
      merged.push(lBank);
    } else {
      const rBank = merged[rBankIdx];
      const mergedQuestions = [...rBank.questions];
      for (const lQ of lBank.questions) {
        if (!mergedQuestions.some(q => q.id === lQ.id)) {
          mergedQuestions.push(lQ);
        }
      }
      merged[rBankIdx] = { ...rBank, questions: mergedQuestions };
    }
  }
  return merged;
}

function mergeStats(local: QuestionBankStats, remote: QuestionBankStats): QuestionBankStats {
  const merged = { ...remote };
  for (const [qId, lStats] of Object.entries(local)) {
    if (merged[qId]) {
      // Use max so repeated syncs are idempotent and never double counts
      merged[qId] = {
        correctCount: Math.max(merged[qId].correctCount || 0, lStats.correctCount || 0),
        wrongCount: Math.max(merged[qId].wrongCount || 0, lStats.wrongCount || 0)
      };
    } else {
      merged[qId] = { ...lStats };
    }
  }
  return merged;
}

async function pushInternal(silent = false): Promise<boolean> {
  if (!isConfigured || !supabase || !userState) return false;
  if (!silent) syncLoadingState = true;

  const { error } = await supabase
    .from('studycard_sync')
    .upsert({
      user_id: userState.id,
      decks: deckStore.decks,
      banks: bankStore.banks,
      stats: bankStore.stats,
      updated_at: new Date().toISOString()
    });

  if (!silent) syncLoadingState = false;
  if (error) {
    if (!silent) {
      toastStore.show(i18n.t('syncFailed') + ': ' + error.message, 'error');
    }
    return false;
  }

  deckStore.clearLocalEdits();
  bankStore.clearLocalEdits();
  updateLastSynced();
  if (!silent) {
    toastStore.show(i18n.t('syncSuccess'), 'success');
  }
  return true;
}

async function pullInternal(silent = false, createIfMissing = false): Promise<boolean> {
  if (!isConfigured || !supabase || !userState) return false;
  if (!silent) syncLoadingState = true;

  const { data, error } = await supabase
    .from('studycard_sync')
    .select('decks, banks, stats')
    .eq('user_id', userState.id)
    .single();

  if (error) {
    if (error.code === 'PGRST116') {
      if (createIfMissing) {
        if (!silent) syncLoadingState = false;
        return pushInternal(silent);
      }
      if (!silent) {
        syncLoadingState = false;
        toastStore.show(i18n.t('noCloudData') || 'No remote data found', 'error');
      }
      return false;
    }
    if (!silent) {
      syncLoadingState = false;
      toastStore.show(i18n.t('syncFailed') + ': ' + error.message, 'error');
    }
    return false;
  }

  if (data) {
    isApplyingRemote = true;
    try {
      deckStore.setDecks(data.decks || []);
      bankStore.setBanksAndStats(data.banks || [], data.stats || {});
      deckStore.clearLocalEdits();
      bankStore.clearLocalEdits();
    } finally {
      isApplyingRemote = false;
    }
    updateLastSynced();
    if (!silent) {
      syncLoadingState = false;
      toastStore.show(i18n.t('syncSuccess'), 'success');
    }
    return true;
  }

  if (!silent) syncLoadingState = false;
  return false;
}

async function syncMergeInternal(silent = false, forceMerge = false): Promise<boolean> {
  if (!isConfigured || !supabase || !userState) return false;
  if (!silent) syncLoadingState = true;

  const { data, error } = await supabase
    .from('studycard_sync')
    .select('decks, banks, stats')
    .eq('user_id', userState.id)
    .single();

  if (error && error.code !== 'PGRST116') {
    if (!silent) {
      syncLoadingState = false;
      toastStore.show(i18n.t('syncFailed') + ': ' + error.message, 'error');
    }
    return false;
  }

  const localDecks = deckStore.decks;
  const localBanks = bankStore.banks;
  const localStats = bankStore.stats;
  const hasGuestEdits = deckStore.hasLocalEdits() || bankStore.hasLocalEdits();

  let finalDecks: Deck[] = [];
  let finalBanks: QuestionBank[] = [];
  let finalStats: QuestionBankStats = {};
  let needsUpsert = true;

  if (error && error.code === 'PGRST116') {
    // New user with no cloud row yet: upload current local data
    finalDecks = localDecks;
    finalBanks = localBanks;
    finalStats = localStats;
  } else if (data) {
    const remoteDecks: Deck[] = data.decks || [];
    const remoteBanks: QuestionBank[] = data.banks || [];
    const remoteStats: QuestionBankStats = data.stats || {};

    if (!forceMerge && !hasGuestEdits) {
      // Fresh login with untouched defaults: take authoritative cloud data directly
      // without resurrecting sample decks/banks the user may have deleted
      finalDecks = remoteDecks;
      finalBanks = remoteBanks;
      finalStats = remoteStats;
      needsUpsert = false;
    } else {
      finalDecks = mergeDecks(localDecks, remoteDecks);
      finalBanks = mergeBanks(localBanks, remoteBanks);
      finalStats = mergeStats(localStats, remoteStats);
    }
  }

  if (needsUpsert) {
    const { error: upsertError } = await supabase
      .from('studycard_sync')
      .upsert({
        user_id: userState.id,
        decks: finalDecks,
        banks: finalBanks,
        stats: finalStats,
        updated_at: new Date().toISOString()
      });

    if (upsertError) {
      if (!silent) {
        syncLoadingState = false;
        toastStore.show(i18n.t('syncFailed') + ': ' + upsertError.message, 'error');
      }
      return false;
    }
  }

  // Update both local stores atomically without triggering auto-sync
  isApplyingRemote = true;
  try {
    deckStore.setDecks(finalDecks);
    bankStore.setBanksAndStats(finalBanks, finalStats);
    deckStore.clearLocalEdits();
    bankStore.clearLocalEdits();
  } finally {
    isApplyingRemote = false;
  }

  updateLastSynced();

  if (!silent) {
    syncLoadingState = false;
    toastStore.show(i18n.t('syncSuccess'), 'success');
  }
  return true;
}
