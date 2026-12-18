import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Network } from '@capacitor/network';
import { buildDailyPurchasesCsv, buildTransactionsCsv } from '../core/csv';
import {
  formatDayDate,
  getLocalBusinessDate,
  getPeriodRange,
  isValidIsoDate
} from '../core/dates';
import { t, type I18nKey } from '../core/i18n';
import { dryRunLegacyImport, type MigrationDryRunReport } from '../core/migration';
import {
  formatDigitsForLang,
  formatMoney,
  parseAmountToPiasters,
  piastersToDecimalString,
  sanitizeNumericInput
} from '../core/money';
import { signOutUser } from '../services/authService';
import {
  addCategoriesBatch,
  addDailyPurchase,
  addSavingsToGoalDirect,
  archiveCategory,
  archiveGoal,
  bootstrapAndLoadUserData,
  createSavingsGoal,
  deleteDailyPurchase,
  deleteMyAccountDataRpc,
  editTransactionRpc,
  importLegacyDryRunToCloud,
  markGoalPurchasedRpc,
  recordTransactionRpc,
  resetUserLedgerRpc,
  saveCloudSnapshot,
  savePeriodBudget,
  updateProfilePreferences,
  voidTransactionRpc,
  type LoadedAppData
} from '../services/ledgerRepository';
import {
  clearPendingOps,
  enqueuePendingOp,
  generateIdempotencyKey,
  loadPendingOps,
  removePendingOp
} from '../services/pendingQueue';
import type {
  BudgetPeriod,
  Category,
  DraftCategory,
  FilterDays,
  GoalPriority,
  Lang,
  PendingOperation,
  Theme,
  TransactionKind,
  TransactionRecord
} from '../types/models';
import { renderAuthView } from './authView';
import { byId, clearEl, createEl } from './dom';

type ViewName = 'home' | 'organize' | 'spending' | 'wishlist' | 'customPeriod';

export class MoneyTrackApp {
  private userId: string | null = null;
  private data: LoadedAppData | null = null;
  private currentView: ViewName = 'home';
  private guestLang: Lang = 'ar';
  private guestTheme: Theme = 'light';
  private pendingCategories: DraftCategory[] = [];
  private pendingOps: PendingOperation[] = [];
  private isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  private activeSavingsGoalId: string | null = null;
  private editingTx: TransactionRecord | null = null;
  private pendingMigrationReport: MigrationDryRunReport | null = null;
  private confirmCallback: (() => void | Promise<void>) | null = null;
  private popupTimer: number | null = null;
  private deferredInstallPrompt: { prompt: () => void; userChoice: Promise<unknown> } | null = null;

  public async init(): Promise<void> {
    this.bindGlobalListeners();
    this.applyTheme(this.guestTheme);
    this.applyLang(this.guestLang);
    await this.setupNetworkMonitoring();
    await this.setupCapacitorListeners();
  }

  public async onSignedIn(userId: string): Promise<void> {
    this.userId = userId;
    this.pendingOps = await loadPendingOps(userId);
    byId('auth-shell').classList.add('hidden');
    byId('app-shell').classList.remove('hidden');
    await this.flushPendingOps();
    await this.reloadFromServer();
    this.navigate('home');
    await this.ensureDailySnapshotIfMissing();
  }

  public async onSignedOut(): Promise<void> {
    this.userId = null;
    this.data = null;
    this.pendingCategories = [];
    this.pendingOps = [];
    this.editingTx = null;
    this.activeSavingsGoalId = null;
    byId('app-shell').classList.add('hidden');
    byId('auth-shell').classList.remove('hidden');
    renderAuthView(byId('auth-shell'), {
      getLang: () => this.getLang(),
      onAuthenticated: () => {}
    });
  }

  private getLang(): Lang {
    return this.data?.profile.lang ?? this.guestLang;
  }

  private getTheme(): Theme {
    return this.data?.profile.theme ?? this.guestTheme;
  }

  private getCurrency(): string {
    return this.data?.profile.currency ?? 'EGP';
  }

  private getTimezone(): string {
    return this.data?.profile.timezone ?? 'Africa/Cairo';
  }

  private todayStr(): string {
    return getLocalBusinessDate(new Date(), this.getTimezone());
  }

  private async setupNetworkMonitoring(): Promise<void> {
    try {
      const status = await Network.getStatus();
      this.isOnline = status.connected;
      this.updateStatusBadge();
      Network.addListener('networkStatusChange', (s) => {
        this.isOnline = s.connected;
        this.updateStatusBadge();
        if (s.connected && this.userId) {
          void this.flushPendingOps().then(() => this.reloadFromServer());
        }
      });
    } catch {
      window.addEventListener('online', () => {
        this.isOnline = true;
        this.updateStatusBadge();
        if (this.userId) void this.flushPendingOps().then(() => this.reloadFromServer());
      });
      window.addEventListener('offline', () => {
        this.isOnline = false;
        this.updateStatusBadge();
      });
    }
  }

  private async setupCapacitorListeners(): Promise<void> {
    if (!Capacitor.isNativePlatform()) return;
    try {
      await CapApp.addListener('backButton', ({ canGoBack }) => {
        const openModal = document.querySelector('.modal-backdrop.open');
        if (openModal) {
          openModal.classList.remove('open');
          return;
        }
        if (this.currentView !== 'home') {
          this.navigate('home');
          return;
        }
        if (!canGoBack) {
          void CapApp.minimizeApp();
        }
      });
    } catch {
      // Ignore if running outside native shell
    }
  }

  private bindGlobalListeners(): void {
    window.addEventListener('beforeinstallprompt', (ev) => {
      ev.preventDefault();
      this.deferredInstallPrompt = ev as unknown as {
        prompt: () => void;
        userChoice: Promise<unknown>;
      };
    });

    document.addEventListener('input', (e) => {
      const target = e.target;
      if (target instanceof HTMLInputElement && target.classList.contains('num-only')) {
        const sanitized = sanitizeNumericInput(target.value);
        if (target.value !== sanitized) {
          target.value = sanitized;
        }
      }
    });

    // Topbar controls
    byId('brand-home-btn').addEventListener('click', () => {
      if (this.data) this.navigate('home');
    });
    byId('lang-btn').addEventListener('click', () => void this.toggleLang());
    byId('theme-btn').addEventListener('click', () => void this.toggleTheme());
    byId('install-btn').addEventListener('click', () => this.handleInstallClick());
    byId('install-modal-close').addEventListener('click', () =>
      byId('install-modal').classList.remove('open')
    );

    // Home view
    byId('edit-name-btn').addEventListener('click', () => this.openNameModal());
    byId('name-modal-cancel').addEventListener('click', () =>
      byId('name-modal').classList.remove('open')
    );
    byId('name-modal-save').addEventListener('click', () => void this.saveUserName());

    document.querySelectorAll<HTMLButtonElement>('.home-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.period as BudgetPeriod;
        if (p) void this.setBudgetPeriod(p);
      });
    });

    byId('nav-organize').addEventListener('click', () => this.navigate('organize'));
    byId('nav-spending').addEventListener('click', () => this.navigate('spending'));
    byId('nav-wishlist').addEventListener('click', () => this.navigate('wishlist'));
    byId('nav-customPeriod').addEventListener('click', () => this.navigate('customPeriod'));

    document.querySelectorAll<HTMLButtonElement>('[data-back-home]').forEach((btn) => {
      btn.addEventListener('click', () => this.navigate('home'));
    });

    // Footer & migration
    byId('btn-auto-backups').addEventListener('click', () => this.openAutoBackupModal());
    byId('auto-backup-close').addEventListener('click', () =>
      byId('auto-backup-modal').classList.remove('open')
    );
    byId('auto-backup-ok').addEventListener('click', () =>
      byId('auto-backup-modal').classList.remove('open')
    );
    byId('btn-take-snapshot-now').addEventListener('click', () => void this.takeSnapshotNow());
    byId('btn-export-json').addEventListener('click', () => this.exportBackupJSON());
    byId('btn-restore-json').addEventListener('click', () =>
      byId<HTMLInputElement>('restore-file').click()
    );
    byId<HTMLInputElement>('restore-file').addEventListener('change', (ev) =>
      this.handleImportBackupFile(ev)
    );
    byId('btn-reset-data').addEventListener('click', () => this.confirmResetAllData());
    byId('btn-sign-out').addEventListener('click', () => void this.handleSignOut());
    byId('btn-delete-account').addEventListener('click', () => this.confirmDeleteAccount());
    byId('btn-retry-sync').addEventListener('click', () => void this.retryPendingQueue());
    byId('btn-detect-legacy').addEventListener('click', () => this.detectBrowserLegacyData());

    // Migration modal
    byId('migration-cancel-btn').addEventListener('click', () => {
      this.pendingMigrationReport = null;
      byId('migration-modal').classList.remove('open');
    });
    byId('migration-confirm-btn').addEventListener('click', () => void this.executeMigration());

    // Organize view
    document.querySelectorAll<HTMLButtonElement>('.org-period-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.period as BudgetPeriod;
        if (p) void this.setBudgetPeriod(p);
      });
    });
    byId('btn-save-budget').addEventListener('click', () => void this.saveBudget());
    byId('btn-add-cat-draft').addEventListener('click', () => this.addCategoryDraft());
    byId('btn-commit-cats').addEventListener('click', () => void this.commitPendingCategories());

    // Spending & Ledger view
    document.querySelectorAll<HTMLButtonElement>('.spend-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const days = Number(btn.dataset.days) as FilterDays;
        if (days === 1 || days === 7 || days === 30) void this.setFilterDays(days);
      });
    });
    byId<HTMLSelectElement>('tx-kind').addEventListener('change', () => this.syncTxFormFields());
    byId('btn-add-tx').addEventListener('click', () => void this.submitNewTransaction());
    byId('btn-export-csv').addEventListener('click', () => this.exportTransactionsCSV());

    // Edit transaction modal
    byId('edit-tx-cancel').addEventListener('click', () => {
      this.editingTx = null;
      byId('edit-tx-modal').classList.remove('open');
    });
    byId('edit-tx-save').addEventListener('click', () => void this.submitEditTransaction());

    // Wishlist view
    byId('btn-add-goal').addEventListener('click', () => void this.submitNewGoal());
    byId('add-savings-cancel').addEventListener('click', () =>
      byId('add-savings-modal').classList.remove('open')
    );
    byId('add-savings-save').addEventListener('click', () => void this.submitAddSavings());

    // Custom Period view
    byId<HTMLInputElement>('selected-day-date').addEventListener('change', () =>
      void this.updateSelectedDay()
    );
    byId('btn-add-cp').addEventListener('click', () => void this.submitCustomPurchase());
    byId('btn-export-cp-csv').addEventListener('click', () => this.exportCustomPeriodCSV());

    // Confirm modal & Toast
    byId('app-confirm-cancel').addEventListener('click', () => this.closeAppConfirm());
    byId('save-popup').addEventListener('click', () =>
      byId('save-popup').classList.remove('show')
    );
  }

  private async reloadFromServer(): Promise<void> {
    if (!this.userId) return;
    this.setSavingStatus('saving');
    try {
      this.data = await bootstrapAndLoadUserData(
        this.userId,
        this.data?.profile.filter_days ?? 30
      );
      this.applyTheme(this.data.profile.theme);
      this.applyLang(this.data.profile.lang);
      this.setSavingStatus('connected');
      this.renderAll();
    } catch (err) {
      this.setSavingStatus('offline');
      const msg = err instanceof Error ? err.message : 'Sync failed';
      this.showSavePopup(msg, true);
    }
  }

  private setSavingStatus(mode: 'connected' | 'saving' | 'saved' | 'offline'): void {
    const lang = this.getLang();
    const badge = byId('save-status-badge');
    badge.classList.remove('offline');
    if (!this.isOnline || mode === 'offline') {
      badge.textContent = t(lang, 'cloudOffline');
      badge.classList.add('offline');
    } else if (mode === 'saving') {
      badge.textContent = t(lang, 'cloudSaving');
    } else if (mode === 'saved') {
      badge.textContent = t(lang, 'cloudSaved');
      window.setTimeout(() => {
        if (this.isOnline) badge.textContent = t(this.getLang(), 'cloudConnected');
      }, 1500);
    } else {
      badge.textContent = t(lang, 'cloudConnected');
    }
  }

  private updateStatusBadge(): void {
    this.setSavingStatus(this.isOnline ? 'connected' : 'offline');
    this.renderPendingBanner();
  }

  private showSavePopup(customText?: string, isDanger = false): void {
    const popup = byId('save-popup');
    const textEl = byId('save-popup-text');
    const iconEl = byId('save-popup-icon');
    const lang = this.getLang();
    textEl.textContent =
      customText ?? (lang === 'ar' ? 'اتحفظت بنجاح' : 'Saved successfully');
    iconEl.textContent = isDanger ? '!' : '✓';
    popup.classList.toggle('danger', isDanger);
    popup.classList.add('show');
    if (this.popupTimer) window.clearTimeout(this.popupTimer);
    this.popupTimer = window.setTimeout(() => popup.classList.remove('show'), 2000);
  }

  private showAppConfirm(
    message: string,
    onConfirm: () => void | Promise<void>,
    isPrimary = false
  ): void {
    const lang = this.getLang();
    const modal = byId('app-confirm-modal');
    const msgEl = byId('app-confirm-msg');
    const iconEl = byId('app-confirm-icon');
    const okBtn = byId<HTMLButtonElement>('app-confirm-ok');
    const cancelBtn = byId<HTMLButtonElement>('app-confirm-cancel');

    msgEl.textContent = message;
    cancelBtn.textContent = t(lang, 'cancelBtn');
    if (isPrimary) {
      iconEl.textContent = '✓';
      iconEl.classList.add('primary');
      okBtn.className = 'btn';
      okBtn.textContent = lang === 'ar' ? 'نعم، تأكيد' : 'Yes, Confirm';
    } else {
      iconEl.textContent = '🗑️';
      iconEl.classList.remove('primary');
      okBtn.className = 'btn btn-danger-solid';
      okBtn.textContent = lang === 'ar' ? 'نعم، احذف' : 'Yes, Delete';
    }
    this.confirmCallback = onConfirm;
    okBtn.onclick = () => {
      const fn = this.confirmCallback;
      this.closeAppConfirm();
      if (fn) void fn();
    };
    modal.classList.add('open');
  }

  private closeAppConfirm(): void {
    byId('app-confirm-modal').classList.remove('open');
    this.confirmCallback = null;
  }

  private applyTheme(theme: Theme): void {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    byId('theme-btn').textContent = theme === 'dark' ? '☀️' : '🌙';
  }

  private applyLang(lang: Lang): void {
    const ar = lang === 'ar';
    document.documentElement.lang = lang;
    document.documentElement.dir = ar ? 'rtl' : 'ltr';
    byId('lang-btn').textContent = ar ? 'EN' : 'عربي';
    byId('install-top-text').textContent = t(lang, 'installTop');
    byId('install-btn').classList.toggle('hidden', Capacitor.isNativePlatform());
    ['arrow-1', 'arrow-2', 'arrow-3', 'arrow-4'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.textContent = ar ? '←' : '→';
    });
    document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n') as keyof typeof import('../core/i18n').i18n.ar;
      if (key) el.textContent = t(lang, key);
    });
    document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute(
        'data-i18n-placeholder'
      ) as keyof typeof import('../core/i18n').i18n.ar;
      if (key) el.placeholder = t(lang, key);
    });
    this.updateStatusBadge();
  }

  private async toggleTheme(): Promise<void> {
    const next: Theme = this.getTheme() === 'dark' ? 'light' : 'dark';
    this.guestTheme = next;
    if (this.data && this.userId) {
      this.data.profile.theme = next;
      this.applyTheme(next);
      await updateProfilePreferences(this.userId, { theme: next });
    } else {
      this.applyTheme(next);
    }
  }

  private async toggleLang(): Promise<void> {
    const next: Lang = this.getLang() === 'ar' ? 'en' : 'ar';
    this.guestLang = next;
    if (this.data && this.userId) {
      this.data.profile.lang = next;
      this.applyLang(next);
      this.renderAll();
      await updateProfilePreferences(this.userId, { lang: next });
    } else {
      this.applyLang(next);
      renderAuthView(byId('auth-shell'), {
        getLang: () => this.getLang(),
        onAuthenticated: () => {}
      });
    }
  }

  private handleInstallClick(): void {
    if (this.deferredInstallPrompt) {
      this.deferredInstallPrompt.prompt();
      void this.deferredInstallPrompt.userChoice.then(() => {
        this.deferredInstallPrompt = null;
      });
      return;
    }
    const lang = this.getLang();
    byId('install-modal-body').textContent =
      lang === 'ar'
        ? 'افتح التطبيق في Chrome أو Brave واضغط على القائمة (⋮) ثم اختر Install app / إضافة إلى الشاشة الرئيسية، أو استخدم نسخة الأندرويد APK.'
        : 'Open in Chrome or Brave, tap (⋮), and choose Install app, or install the Android APK.';
    byId('install-modal').classList.add('open');
  }

  private navigate(view: ViewName): void {
    const valid: ViewName[] = ['home', 'organize', 'spending', 'wishlist', 'customPeriod'];
    this.currentView = valid.includes(view) ? view : 'home';
    valid.forEach((v) =>
      byId(`view-${v}`).classList.toggle('hidden', v !== this.currentView)
    );
    if (this.currentView === 'spending') {
      const expDate = byId<HTMLInputElement>('exp-date');
      if (!expDate.value) expDate.value = this.todayStr();
      this.syncTxFormFields();
    }
    this.renderAll();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  private async setBudgetPeriod(period: BudgetPeriod): Promise<void> {
    if (!this.data || !this.userId) return;
    this.data.profile.budget_period = period;
    this.pendingCategories = [];
    this.renderAll();
    await updateProfilePreferences(this.userId, { budget_period: period });
  }

  private openNameModal(): void {
    if (!this.data) return;
    byId<HTMLInputElement>('user-name-ar-input').value = this.data.profile.user_name_ar;
    byId<HTMLInputElement>('user-name-en-input').value = this.data.profile.user_name_en;
    byId('name-modal').classList.add('open');
  }

  private async saveUserName(): Promise<void> {
    if (!this.data || !this.userId) return;
    const ar = byId<HTMLInputElement>('user-name-ar-input').value.trim();
    const en = byId<HTMLInputElement>('user-name-en-input').value.trim();
    if (!ar && !en) return;
    this.setSavingStatus('saving');
    await updateProfilePreferences(this.userId, {
      user_name_ar: ar || this.data.profile.user_name_ar,
      user_name_en: en || this.data.profile.user_name_en
    });
    byId('name-modal').classList.remove('open');
    await this.reloadFromServer();
    this.showSavePopup();
  }

  private async saveBudget(): Promise<void> {
    if (!this.data || !this.userId) return;
    const parsed = parseAmountToPiasters(
      byId<HTMLInputElement>('monthly-budget-input').value,
      { allowZero: true }
    );
    if (!parsed.ok) {
      this.showSavePopup(
        this.getLang() === 'ar' ? 'أدخل قيمة ميزانية صحيحة' : 'Enter a valid budget',
        true
      );
      return;
    }
    this.setSavingStatus('saving');
    await savePeriodBudget(this.userId, this.data.profile.budget_period, parsed.piasters);
    await this.reloadFromServer();
    this.setSavingStatus('saved');
    this.showSavePopup();
  }

  private addCategoryDraft(): void {
    const nameInput = byId<HTMLInputElement>('new-cat-name');
    const limitInput = byId<HTMLInputElement>('new-cat-limit');
    const name = nameInput.value.trim();
    const parsed = parseAmountToPiasters(limitInput.value, { allowZero: true });
    if (!name || !parsed.ok) {
      this.showSavePopup(
        this.getLang() === 'ar' ? 'أدخل اسم الفئة والحد المخصص' : 'Enter category and limit',
        true
      );
      return;
    }
    this.pendingCategories.push({
      tempId: generateIdempotencyKey(),
      nameAr: name,
      nameEn: name,
      limitPiasters: parsed.piasters
    });
    nameInput.value = '';
    limitInput.value = '';
    this.renderPendingCategories();
  }

  private async commitPendingCategories(): Promise<void> {
    if (!this.data || !this.userId || !this.pendingCategories.length) return;
    this.setSavingStatus('saving');
    await addCategoriesBatch(
      this.userId,
      this.data.profile.budget_period,
      this.pendingCategories
    );
    this.pendingCategories = [];
    await this.reloadFromServer();
    this.setSavingStatus('saved');
    this.showSavePopup();
  }

  private async setFilterDays(days: FilterDays): Promise<void> {
    if (!this.data || !this.userId) return;
    this.data.profile.filter_days = days;
    await updateProfilePreferences(this.userId, { filter_days: days });
    await this.reloadFromServer();
  }

  private syncTxFormFields(): void {
    if (!this.data) return;
    const kind = byId<HTMLSelectElement>('tx-kind').value as TransactionKind;
    byId('dest-account-group').classList.toggle('hidden', kind !== 'transfer');
    byId('orig-expense-group').classList.toggle('hidden', kind !== 'refund');
    byId('tx-category-group').classList.toggle('hidden', kind === 'transfer' || kind === 'opening');

    // Populate account selects
    const accSelect = byId<HTMLSelectElement>('tx-account');
    const destSelect = byId<HTMLSelectElement>('tx-dest-account');
    const prevAcc = accSelect.value;
    const prevDest = destSelect.value;
    clearEl(accSelect);
    clearEl(destSelect);

    const lang = this.getLang();
    for (const acc of this.data.accounts.filter((a) => !a.is_archived)) {
      const label = lang === 'ar' ? acc.name_ar : acc.name_en;
      accSelect.appendChild(createEl('option', { text: label, attrs: { value: acc.id } }));
      destSelect.appendChild(createEl('option', { text: label, attrs: { value: acc.id } }));
    }
    if (prevAcc && this.data.accounts.some((a) => a.id === prevAcc)) {
      accSelect.value = prevAcc;
    }
    if (prevDest && this.data.accounts.some((a) => a.id === prevDest)) {
      destSelect.value = prevDest;
    } else if (this.data.accounts.length > 1) {
      const savingsAcc = this.data.accounts.find((a) => a.kind === 'savings');
      if (savingsAcc) destSelect.value = savingsAcc.id;
    }

    // Populate category suggestions datalist
    const catList = byId('category-suggestions');
    clearEl(catList);
    const seen = new Set<string>();
    for (const c of this.data.categories) {
      const label = lang === 'ar' ? c.name_ar : c.name_en;
      if (!seen.has(label)) {
        seen.add(label);
        catList.appendChild(createEl('option', { attrs: { value: label } }));
      }
    }

    // Populate original expenses for refund
    const origSelect = byId<HTMLSelectElement>('tx-orig-expense');
    clearEl(origSelect);
    const activeExpenses = this.data.transactions.filter(
      (tx) => tx.state === 'active' && tx.kind === 'expense'
    );
    for (const exp of activeExpenses) {
      const title = this.getTransactionTitle(exp);
      const label = `${title} — ${formatMoney(exp.amount_piasters, lang, this.getCurrency())} (${exp.business_date})`;
      origSelect.appendChild(createEl('option', { text: label, attrs: { value: exp.id } }));
    }
  }

  private async submitNewTransaction(): Promise<void> {
    if (!this.data || !this.userId) return;
    const lang = this.getLang();
    const kind = byId<HTMLSelectElement>('tx-kind').value as TransactionKind;
    const amountRes = parseAmountToPiasters(byId<HTMLInputElement>('exp-amount').value);
    const catText = byId<HTMLInputElement>('exp-category').value.trim();
    const dateVal = byId<HTMLInputElement>('exp-date').value || this.todayStr();
    const accountId = byId<HTMLSelectElement>('tx-account').value;
    const destAccountId = byId<HTMLSelectElement>('tx-dest-account').value;
    const origTxId = byId<HTMLSelectElement>('tx-orig-expense').value;
    const noteVal = byId<HTMLInputElement>('tx-note').value.trim();

    if (!amountRes.ok) {
      this.showSavePopup(
        lang === 'ar' ? 'أدخل مبلغاً صحيحاً (حتى قرشين)' : 'Enter a valid amount',
        true
      );
      return;
    }
    if (!isValidIsoDate(dateVal)) {
      this.showSavePopup(lang === 'ar' ? 'تاريخ غير صالح' : 'Invalid date', true);
      return;
    }
    if ((kind === 'expense' || kind === 'income') && !catText) {
      this.showSavePopup(
        lang === 'ar' ? 'أدخل الفئة أو الوصف' : 'Enter a category or title',
        true
      );
      return;
    }
    if (kind === 'transfer' && (!destAccountId || destAccountId === accountId)) {
      this.showSavePopup(
        lang === 'ar' ? 'اختر حساب وجهة مختلف للتحويل' : 'Choose a different destination account',
        true
      );
      return;
    }
    if (kind === 'refund' && !origTxId) {
      this.showSavePopup(
        lang === 'ar' ? 'اختر المصروف الأصلي للاسترداد' : 'Select original expense to refund',
        true
      );
      return;
    }

    const matchedCat = this.findMatchingCategory(catText);
    const idempotencyKey = generateIdempotencyKey();
    const payload = {
      idempotencyKey,
      kind,
      amountPiasters: amountRes.piasters,
      businessDate: dateVal,
      accountId,
      destinationAccountId: kind === 'transfer' ? destAccountId : null,
      categoryId: matchedCat?.id ?? null,
      categoryText: catText || (kind === 'transfer' ? (lang === 'ar' ? 'تحويل' : 'Transfer') : null),
      originalTransactionId: kind === 'refund' ? origTxId : null,
      note: noteVal || null
    };

    this.setSavingStatus('saving');
    try {
      await recordTransactionRpc(payload);
      byId<HTMLInputElement>('exp-amount').value = '';
      byId<HTMLInputElement>('exp-category').value = '';
      byId<HTMLInputElement>('tx-note').value = '';
      byId<HTMLInputElement>('exp-date').value = this.todayStr();
      await this.reloadFromServer();
      this.setSavingStatus('saved');
      this.showSavePopup();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Queue only on network/transient failures; do NOT queue validation/business errors
      if (!this.isOnline || /fetch|network|timeout/i.test(msg)) {
        this.pendingOps = await enqueuePendingOp(this.userId, {
          id: idempotencyKey,
          userId: this.userId,
          operation: 'record_transaction',
          idempotencyKey,
          payload,
          createdAt: new Date().toISOString(),
          attempts: 1,
          lastError: msg
        });
        this.renderPendingBanner();
        this.showSavePopup(
          lang === 'ar'
            ? 'تعذر الاتصال — تم حفظ العملية لإعادة المحاولة بأمان'
            : 'Offline — queued safely for retry',
          true
        );
      } else {
        this.showSavePopup(msg, true);
      }
    }
  }

  private openEditTxModal(tx: TransactionRecord): void {
    this.editingTx = tx;
    byId<HTMLInputElement>('edit-tx-amount').value = piastersToDecimalString(tx.amount_piasters);
    byId<HTMLInputElement>('edit-tx-category').value = tx.category_text ?? '';
    byId<HTMLInputElement>('edit-tx-date').value = tx.business_date;
    byId<HTMLInputElement>('edit-tx-note').value = tx.note ?? '';
    byId('edit-tx-modal').classList.add('open');
  }

  private async submitEditTransaction(): Promise<void> {
    if (!this.editingTx || !this.userId) return;
    const lang = this.getLang();
    const amt = parseAmountToPiasters(byId<HTMLInputElement>('edit-tx-amount').value);
    const dateVal = byId<HTMLInputElement>('edit-tx-date').value;
    const catText = byId<HTMLInputElement>('edit-tx-category').value.trim();
    const note = byId<HTMLInputElement>('edit-tx-note').value.trim();

    if (!amt.ok || !isValidIsoDate(dateVal)) {
      this.showSavePopup(lang === 'ar' ? 'بيانات غير صالحة' : 'Invalid input', true);
      return;
    }

    const matched = this.findMatchingCategory(catText);
    try {
      this.setSavingStatus('saving');
      await editTransactionRpc({
        idempotencyKey: generateIdempotencyKey(),
        transactionId: this.editingTx.id,
        expectedRevision: this.editingTx.revision,
        amountPiasters: amt.piasters,
        businessDate: dateVal,
        categoryId: matched?.id ?? this.editingTx.category_id,
        categoryText: catText || this.editingTx.category_text,
        note: note || null
      });
      this.editingTx = null;
      byId('edit-tx-modal').classList.remove('open');
      await this.reloadFromServer();
      this.setSavingStatus('saved');
      this.showSavePopup();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('REVISION_CONFLICT')) {
        await this.reloadFromServer();
        this.showSavePopup(
          lang === 'ar'
            ? 'تم تعديل هذه العملية من جهاز آخر — تم تحديث البيانات'
            : 'Modified elsewhere — reloaded latest version',
          true
        );
      } else {
        this.showSavePopup(msg, true);
      }
    }
  }

  private confirmVoidTransaction(tx: TransactionRecord): void {
    const lang = this.getLang();
    this.showAppConfirm(t(lang, 'deleteConfirm'), async () => {
      try {
        this.setSavingStatus('saving');
        await voidTransactionRpc({
          idempotencyKey: generateIdempotencyKey(),
          transactionId: tx.id,
          expectedRevision: tx.revision
        });
        await this.reloadFromServer();
        this.setSavingStatus('saved');
        this.showSavePopup(t(lang, 'deletedSuccess'), true);
      } catch (err) {
        this.showSavePopup(err instanceof Error ? err.message : 'Error', true);
      }
    });
  }

  private async submitNewGoal(): Promise<void> {
    if (!this.data || !this.userId) return;
    const lang = this.getLang();
    const nameEl = byId<HTMLInputElement>('goal-name');
    const targetEl = byId<HTMLInputElement>('goal-target');
    const savedEl = byId<HTMLInputElement>('goal-saved');
    const prioEl = byId<HTMLSelectElement>('goal-priority');

    const name = nameEl.value.trim();
    const targetRes = parseAmountToPiasters(targetEl.value);
    const savedRes = parseAmountToPiasters(savedEl.value || '0', { allowZero: true });
    if (!name || !targetRes.ok || !savedRes.ok) {
      this.showSavePopup(
        lang === 'ar' ? 'أدخل اسم الهدف والمبلغ المطلوب بشكل صحيح' : 'Enter valid goal details',
        true
      );
      return;
    }

    const cashAcc = this.data.accounts.find((a) => a.kind === 'cash');
    this.setSavingStatus('saving');
    await createSavingsGoal(this.userId, {
      name,
      targetPiasters: targetRes.piasters,
      savedPiasters: savedRes.piasters,
      priority: prioEl.value as GoalPriority,
      linkedAccountId: cashAcc?.id ?? null
    });
    nameEl.value = '';
    targetEl.value = '';
    savedEl.value = '0';
    await this.reloadFromServer();
    this.setSavingStatus('saved');
    this.showSavePopup();
  }

  private openAddSavingsModal(goalId: string): void {
    const lang = this.getLang();
    this.activeSavingsGoalId = goalId;
    byId('add-savings-title').textContent =
      lang === 'ar' ? 'إضافة مبلغ للتحويش' : 'Add Savings';
    byId('add-savings-label').textContent = t(lang, 'addSavingsPrompt');
    byId<HTMLInputElement>('add-savings-input').value = '';
    byId('add-savings-modal').classList.add('open');
    window.setTimeout(() => byId<HTMLInputElement>('add-savings-input').focus(), 50);
  }

  private async submitAddSavings(): Promise<void> {
    if (!this.data || !this.userId || !this.activeSavingsGoalId) return;
    const goal = this.data.goals.find((g) => g.id === this.activeSavingsGoalId);
    const amt = parseAmountToPiasters(byId<HTMLInputElement>('add-savings-input').value);
    byId('add-savings-modal').classList.remove('open');
    this.activeSavingsGoalId = null;

    if (!goal || !amt.ok) return;
    const cashAcc = this.data.accounts.find((a) => a.kind === 'cash');
    this.setSavingStatus('saving');
    await addSavingsToGoalDirect(
      this.userId,
      goal.id,
      goal.saved_piasters,
      amt.piasters,
      cashAcc?.id ?? null
    );
    await this.reloadFromServer();
    this.setSavingStatus('saved');
    this.showSavePopup();
  }

  private async updateSelectedDay(): Promise<void> {
    if (!this.data || !this.userId) return;
    const day = byId<HTMLInputElement>('selected-day-date').value;
    if (!isValidIsoDate(day)) return;
    this.data.profile.selected_day = day;
    byId<HTMLInputElement>('cp-item-date').value = day;
    await updateProfilePreferences(this.userId, { selected_day: day });
    this.renderCustomPeriod();
  }

  private async submitCustomPurchase(): Promise<void> {
    if (!this.data || !this.userId) return;
    const nameEl = byId<HTMLInputElement>('cp-item-name');
    const amtEl = byId<HTMLInputElement>('cp-item-amount');
    const dateEl = byId<HTMLInputElement>('cp-item-date');
    const itemName = nameEl.value.trim();
    const amtRes = parseAmountToPiasters(amtEl.value);
    const date = dateEl.value || this.data.profile.selected_day || this.todayStr();
    if (!itemName || !amtRes.ok || !isValidIsoDate(date)) {
      this.showSavePopup(
        this.getLang() === 'ar' ? 'أدخل اسم الحاجة والسعر' : 'Enter item name and price',
        true
      );
      return;
    }
    this.setSavingStatus('saving');
    await addDailyPurchase(this.userId, itemName, amtRes.piasters, date);
    this.data.profile.selected_day = date;
    await updateProfilePreferences(this.userId, { selected_day: date });
    nameEl.value = '';
    amtEl.value = '';
    await this.reloadFromServer();
    this.setSavingStatus('saved');
    this.showSavePopup();
  }

  private async flushPendingOps(): Promise<void> {
    if (!this.userId || !this.isOnline || !this.pendingOps.length) return;
    for (const op of [...this.pendingOps]) {
      try {
        if (op.operation === 'record_transaction') {
          await recordTransactionRpc(op.payload as never);
        }
        this.pendingOps = await removePendingOp(this.userId, op.idempotencyKey);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/fetch|network|timeout/i.test(msg)) {
          // Permanent validation error — remove from retry queue to prevent infinite loop
          this.pendingOps = await removePendingOp(this.userId, op.idempotencyKey);
        }
      }
    }
    this.renderPendingBanner();
  }

  private async retryPendingQueue(): Promise<void> {
    await this.flushPendingOps();
    await this.reloadFromServer();
  }

  private async ensureDailySnapshotIfMissing(): Promise<void> {
    if (!this.data || !this.userId) return;
    const today = this.todayStr();
    if (this.data.snapshots.some((s) => s.snapshot_date === today)) return;
    await this.takeSnapshotInternal(false);
  }

  private async takeSnapshotNow(): Promise<void> {
    await this.takeSnapshotInternal(true);
    await this.reloadFromServer();
    this.renderAutoBackupsList();
    this.showSavePopup(
      this.getLang() === 'ar' ? 'تم أخذ نسخة احتياطية' : 'Snapshot saved'
    );
  }

  private async takeSnapshotInternal(manual: boolean): Promise<void> {
    if (!this.data || !this.userId) return;
    const today = this.todayStr();
    const nowTime = manual
      ? new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
      : '00:00';
    await saveCloudSnapshot(
      this.userId,
      today,
      nowTime,
      {
        expenses: this.data.transactions.filter((x) => x.state === 'active').length,
        custom: this.data.dailyPurchases.length,
        goals: this.data.goals.length
      },
      {
        exportedAt: new Date().toISOString(),
        budgets: this.data.budgets,
        categories: this.data.categories,
        transactions: this.data.transactions,
        goals: this.data.goals,
        dailyPurchases: this.data.dailyPurchases
      }
    );
  }

  private openAutoBackupModal(): void {
    const lang = this.getLang();
    byId('auto-backup-desc').textContent =
      lang === 'ar'
        ? 'بياناتك محفوظة تلقائياً في Supabase مع كل عملية، بالإضافة إلى نسخة يومية مجدولة.'
        : 'Your data is saved automatically to Supabase on every action, plus a daily cloud snapshot.';
    this.renderAutoBackupsList();
    byId('auto-backup-modal').classList.add('open');
  }

  private renderAutoBackupsList(): void {
    const container = byId('auto-backups-list');
    clearEl(container);
    if (!this.data) return;
    const lang = this.getLang();
    if (!this.data.snapshots.length) {
      container.appendChild(
        createEl('p', {
          text:
            lang === 'ar' ? 'لا توجد نسخ تلقائية مسجلة بعد.' : 'No automatic backups yet.',
          attrs: { style: 'font-size:13px;color:var(--text-muted);text-align:center;padding:12px;' }
        })
      );
      return;
    }

    for (const snap of this.data.snapshots) {
      const metaText =
        lang === 'ar'
          ? `عمليات: ${formatDigitsForLang(snap.expenses_count, lang)} | مشتريات: ${formatDigitsForLang(snap.custom_count, lang)} | أهداف: ${formatDigitsForLang(snap.goals_count, lang)}`
          : `Tx: ${snap.expenses_count} | Purchases: ${snap.custom_count} | Goals: ${snap.goals_count}`;

      container.appendChild(
        createEl('div', { className: 'tx-row' }, [
          createEl('div', {}, [
            createEl('div', {
              className: 'tx-cat',
              text: `📅 ${formatDayDate(snap.snapshot_date, lang)} — ${formatDigitsForLang(snap.snapshot_time, lang)}`
            }),
            createEl('div', { className: 'tx-meta', text: metaText })
          ]),
          createEl('button', {
            className: 'btn btn-secondary btn-sm',
            text: lang === 'ar' ? 'تنزيل' : 'Download',
            onClick: () =>
              this.downloadTextFile(
                `MoneyTrack_Snapshot_${snap.snapshot_date}.json`,
                JSON.stringify(snap.payload, null, 2),
                'application/json'
              )
          })
        ])
      );
    }
  }

  private exportBackupJSON(): void {
    if (!this.data) return;
    const payload = {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      currency: this.getCurrency(),
      unit: 'piasters',
      profile: this.data.profile,
      accounts: this.data.accounts,
      budgets: this.data.budgets,
      categories: this.data.categories,
      transactions: this.data.transactions,
      goals: this.data.goals,
      dailyPurchases: this.data.dailyPurchases
    };
    this.downloadTextFile(
      `MoneyTrack_Backup_${this.todayStr()}.json`,
      JSON.stringify(payload, null, 2),
      'application/json'
    );
    this.showSavePopup();
  }

  private handleImportBackupFile(ev: Event): void {
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const parsed = JSON.parse(String(e.target?.result ?? ''));
        const report = dryRunLegacyImport(parsed);
        this.openMigrationPreview(report);
      } catch {
        this.showSavePopup(
          this.getLang() === 'ar' ? 'ملف JSON غير صالح' : 'Invalid JSON file',
          true
        );
      }
    };
    reader.readAsText(file);
    input.value = '';
  }

  private detectBrowserLegacyData(): void {
    const keys = ['money_track_v5', 'money_track_v4', 'money_track_v3', 'money_track_v2'];
    for (const k of keys) {
      const raw = window.localStorage.getItem(k);
      if (raw) {
        try {
          const report = dryRunLegacyImport(JSON.parse(raw));
          this.openMigrationPreview(report);
          return;
        } catch {
          // try next key
        }
      }
    }
    this.showSavePopup(
      this.getLang() === 'ar'
        ? 'لم يتم العثور على بيانات قديمة في هذا المتصفح'
        : 'No legacy localStorage data found in this browser',
      true
    );
  }

  private openMigrationPreview(report: MigrationDryRunReport): void {
    this.pendingMigrationReport = report;
    const lang = this.getLang();
    const cur = this.getCurrency();
    const body = byId('migration-preview-body');
    clearEl(body);
    const lines = [
      `${lang === 'ar' ? 'المصاريف الصالحة:' : 'Valid expenses:'} ${report.totals.expensesCount} (${formatMoney(report.totals.expensesSumPiasters, lang, cur)})`,
      `${lang === 'ar' ? 'الأهداف:' : 'Goals:'} ${report.totals.goalsCount} (${formatMoney(report.totals.goalsSavedSumPiasters, lang, cur)})`,
      `${lang === 'ar' ? 'مشتريات الأيام:' : 'Daily purchases:'} ${report.totals.purchasesCount} (${formatMoney(report.totals.purchasesSumPiasters, lang, cur)})`,
      `${lang === 'ar' ? 'صفوف مرفوضة (غير صالحة):' : 'Rejected rows:'} ${report.totals.rejectedCount}`
    ];
    for (const l of lines) {
      body.appendChild(createEl('div', { text: l, attrs: { style: 'margin-bottom:6px;' } }));
    }
    byId('migration-modal').classList.add('open');
  }

  private async executeMigration(): Promise<void> {
    if (!this.pendingMigrationReport || !this.data || !this.userId) return;
    const cashAcc = this.data.accounts.find((a) => a.kind === 'cash');
    if (!cashAcc) return;
    const report = this.pendingMigrationReport;
    this.pendingMigrationReport = null;
    byId('migration-modal').classList.remove('open');

    this.setSavingStatus('saving');
    const res = await importLegacyDryRunToCloud(this.userId, cashAcc.id, report);
    await this.reloadFromServer();
    this.setSavingStatus('saved');
    const lang = this.getLang();
    this.showSavePopup(
      lang === 'ar'
        ? `تم استيراد ${res.importedExpenses} مصروف (تخطي ${res.skippedDuplicates} مكرر)`
        : `Imported ${res.importedExpenses} expenses (${res.skippedDuplicates} skipped)`
    );
  }

  private exportTransactionsCSV(): void {
    if (!this.data) return;
    const csv = buildTransactionsCsv(
      this.getFilteredTransactions(this.data.profile.filter_days),
      (tx) => this.getTransactionTitle(tx),
      this.getLang()
    );
    this.downloadTextFile(`MoneyTrack_${this.todayStr()}.csv`, csv, 'text/csv;charset=utf-8;');
  }

  private exportCustomPeriodCSV(): void {
    if (!this.data) return;
    const day = this.data.profile.selected_day || this.todayStr();
    const items = this.data.dailyPurchases.filter((p) => p.business_date === day);
    const csv = buildDailyPurchasesCsv(items, this.getLang());
    this.downloadTextFile(`MoneyTrack_Day_${day}.csv`, csv, 'text/csv;charset=utf-8;');
  }

  private downloadTextFile(filename: string, content: string, mimeType: string): void {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type: mimeType }));
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  private confirmResetAllData(): void {
    const lang = this.getLang();
    this.showAppConfirm(t(lang, 'resetConfirm'), async () => {
      this.setSavingStatus('saving');
      await resetUserLedgerRpc();
      this.pendingCategories = [];
      await this.reloadFromServer();
      this.showSavePopup(t(lang, 'resetSuccess'), true);
    });
  }

  private confirmDeleteAccount(): void {
    const lang = this.getLang();
    this.showAppConfirm(t(lang, 'deleteAccountConfirm'), async () => {
      if (this.userId) await clearPendingOps(this.userId);
      await deleteMyAccountDataRpc();
      await signOutUser();
    });
  }

  private async handleSignOut(): Promise<void> {
    if (this.userId) {
      await clearPendingOps(this.userId);
    }
    await signOutUser();
  }

  private findMatchingCategory(text: string): Category | undefined {
    if (!this.data || !text) return undefined;
    const norm = text.trim();
    return this.data.categories.find(
      (c) =>
        c.period === this.data!.profile.budget_period &&
        (c.name_ar.trim() === norm || c.name_en.trim() === norm)
    ) ?? this.data.categories.find((c) => c.name_ar.trim() === norm || c.name_en.trim() === norm);
  }

  private getTransactionTitle(tx: TransactionRecord): string {
    const lang = this.getLang();
    if (tx.category_text && tx.category_text.trim()) return tx.category_text.trim();
    if (tx.category_id && this.data) {
      const cat = this.data.categories.find((c) => c.id === tx.category_id);
      if (cat) return lang === 'ar' ? cat.name_ar : cat.name_en;
    }
    if (tx.kind === 'transfer') return lang === 'ar' ? 'تحويل بين الحسابات' : 'Account Transfer';
    if (tx.kind === 'income') return lang === 'ar' ? 'دخل' : 'Income';
    if (tx.kind === 'opening') return lang === 'ar' ? 'رصيد افتتاحي' : 'Opening Balance';
    if (tx.kind === 'refund') return lang === 'ar' ? 'استرداد' : 'Refund';
    return lang === 'ar' ? 'مصروف' : 'Expense';
  }

  private getFilteredTransactions(days: FilterDays): TransactionRecord[] {
    if (!this.data) return [];
    const { startDate, endDate } = getPeriodRange(days, this.todayStr());
    return this.data.transactions.filter(
      (tx) => tx.business_date >= startDate && tx.business_date <= endDate
    );
  }

  private renderPendingBanner(): void {
    const banner = byId('pending-queue-banner');
    if (!this.pendingOps.length) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    const lang = this.getLang();
    byId('pending-queue-text').textContent = `${t(lang, 'pendingQueueLabel')}: ${formatDigitsForLang(this.pendingOps.length, lang)}`;
  }

  private renderAll(): void {
    if (!this.data) return;
    this.renderPendingBanner();
    this.renderHome();
    this.renderOrganize();
    this.renderSpending();
    this.renderWishlist();
    this.renderCustomPeriod();
  }

  private renderHome(): void {
    if (!this.data) return;
    const lang = this.getLang();
    const cur = this.getCurrency();
    const p = this.data.profile.budget_period;
    const cap = p.charAt(0).toUpperCase() + p.slice(1);
    const userName =
      lang === 'ar' ? this.data.profile.user_name_ar : this.data.profile.user_name_en;

    document.querySelectorAll<HTMLButtonElement>('.home-mode-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.period === p);
    });

    byId('welcome-text').textContent = `${t(lang, 'welcome')} ${userName}`;
    byId('home-budget-label').textContent = t(
      lang,
      `budgetLabel${cap}` as 'budgetLabelMonthly'
    );
    byId('home-spent-label').textContent = t(
      lang,
      `spentLabel${cap}` as 'spentLabelMonthly'
    );
    byId('home-budget').textContent = formatMoney(this.data.budgets[p] ?? 0, lang, cur);

    const periodDays: FilterDays = p === 'daily' ? 1 : p === 'weekly' ? 7 : 30;
    const spentPiasters = this.getFilteredTransactions(periodDays)
      .filter((tx) => tx.state === 'active')
      .reduce((acc, tx) => {
        if (tx.kind === 'expense' || tx.kind === 'transfer_fee') return acc + tx.amount_piasters;
        if (tx.kind === 'refund') return acc - tx.amount_piasters;
        return acc;
      }, 0);

    byId('home-spent').textContent = formatMoney(spentPiasters, lang, cur);
    byId('home-saved').textContent = formatMoney(
      this.data.summary.total_goal_saved_piasters,
      lang,
      cur
    );

    byId('home-cash-bal').textContent = formatMoney(
      this.data.summary.cash_balance_piasters,
      lang,
      cur
    );
    byId('home-savings-bal').textContent = formatMoney(
      this.data.summary.savings_balance_piasters,
      lang,
      cur
    );
    byId('home-avail-cash').textContent = formatMoney(
      this.data.summary.available_cash_piasters,
      lang,
      cur
    );
  }

  private renderOrganize(): void {
    if (!this.data) return;
    const lang = this.getLang();
    const cur = this.getCurrency();
    const p = this.data.profile.budget_period;
    const cap = p.charAt(0).toUpperCase() + p.slice(1);
    const currentBudget = this.data.budgets[p] ?? 0;
    const activeCats = this.data.categories.filter((c) => c.period === p && !c.is_archived);

    document.querySelectorAll<HTMLButtonElement>('.org-period-pill').forEach((b) => {
      b.classList.toggle('active', b.dataset.period === p);
    });
    byId('set-budget-title').textContent = t(lang, `setBudget${cap}` as 'setBudgetMonthly');
    byId('budget-input-label').textContent = t(
      lang,
      `inputLabel${cap}` as 'inputLabelMonthly'
    );
    byId<HTMLInputElement>('monthly-budget-input').value =
      piastersToDecimalString(currentBudget);

    this.renderPendingCategories();

    const alloc = activeCats.reduce((sum, c) => sum + c.limit_piasters, 0);
    byId('budget-allocation-summary').textContent =
      `${t(lang, 'allocatedInfo')} ${formatMoney(alloc, lang, cur)} | ${t(lang, 'unallocatedInfo')} ${formatMoney(currentBudget - alloc, lang, cur)}`;

    const periodDays: FilterDays = p === 'daily' ? 1 : p === 'weekly' ? 7 : 30;
    const periodTx = this.getFilteredTransactions(periodDays).filter(
      (tx) => tx.state === 'active'
    );

    const listEl = byId('categories-list');
    clearEl(listEl);

    for (const c of activeCats) {
      const spent = periodTx
        .filter(
          (tx) =>
            tx.category_id === c.id ||
            (tx.category_text &&
              (tx.category_text.trim() === c.name_ar || tx.category_text.trim() === c.name_en))
        )
        .reduce((sum, tx) => {
          if (tx.kind === 'expense' || tx.kind === 'transfer_fee') return sum + tx.amount_piasters;
          if (tx.kind === 'refund') return sum - tx.amount_piasters;
          return sum;
        }, 0);

      const pct =
        c.limit_piasters > 0
          ? Math.min(100, Math.max(0, Math.round((spent / c.limit_piasters) * 100)))
          : spent > 0
            ? 100
            : 0;
      const over = spent > c.limit_piasters;
      const warn = !over && pct >= 80;

      const box = createEl('div', { className: 'item-box' }, [
        createEl('div', { className: 'item-top' }, [
          createEl('strong', { text: lang === 'ar' ? c.name_ar : c.name_en }),
          createEl(
            'div',
            { attrs: { style: 'display:flex;align-items:center;gap:8px;' } },
            [
              createEl('span', {
                className: `badge ${over ? 'badge-over' : warn ? 'badge-warn' : 'badge-ok'}`,
                text: `${over ? t(lang, 'overLimit') : t(lang, 'withinLimit')} (${formatDigitsForLang(pct, lang)}%)`
              }),
              createEl('button', {
                className: 'btn btn-danger btn-sm',
                text: '✕',
                onClick: () =>
                  this.showAppConfirm(t(lang, 'deleteConfirm'), async () => {
                    await archiveCategory(this.userId!, c.id);
                    await this.reloadFromServer();
                    this.showSavePopup(t(lang, 'deletedSuccess'), true);
                  })
              })
            ]
          )
        ]),
        createEl('div', { className: 'progress-wrap' }, [
          createEl('div', {
            className: `progress-bar ${over ? 'over' : warn ? 'warn' : ''}`,
            attrs: { style: `width:${pct}%` }
          })
        ]),
        createEl(
          'div',
          {
            attrs: {
              style:
                'font-size:13px;color:var(--text-muted);display:flex;justify-content:space-between;'
            }
          },
          [
            createEl('span', {
              text: `${t(lang, 'spentOf')}: ${formatMoney(spent, lang, cur)}`
            }),
            createEl('span', {
              text: `${t(lang, 'fromLimit')}: ${formatMoney(c.limit_piasters, lang, cur)}`
            })
          ]
        )
      ]);

      listEl.appendChild(box);
    }
  }

  private renderPendingCategories(): void {
    const box = byId('pending-categories-box');
    const list = byId('pending-categories-list');
    const badge = byId('pending-count-badge');
    const lang = this.getLang();
    const cur = this.getCurrency();
    clearEl(list);

    if (!this.pendingCategories.length) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    badge.textContent = formatDigitsForLang(this.pendingCategories.length, lang);

    this.pendingCategories.forEach((item, idx) => {
      list.appendChild(
        createEl('div', { className: 'review-row' }, [
          createEl('div', {}, [
            createEl('strong', { text: item.nameAr }),
            document.createTextNode(' — '),
            createEl('span', {
              text: formatMoney(item.limitPiasters, lang, cur),
              attrs: { style: 'color:var(--primary);font-weight:700;' }
            })
          ]),
          createEl('button', {
            className: 'btn btn-danger btn-sm',
            text: '✕',
            onClick: () => {
              this.pendingCategories.splice(idx, 1);
              this.renderPendingCategories();
            }
          })
        ])
      );
    });
  }

  private renderSpending(): void {
    if (!this.data) return;
    const lang = this.getLang();
    const cur = this.getCurrency();
    const filterDays = this.data.profile.filter_days;

    document.querySelectorAll<HTMLButtonElement>('.spend-pill').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.days) === filterDays);
    });

    byId('filtered-period-title').textContent = `${t(lang, 'periodPrefix')} (${t(
      lang,
      `filter${filterDays}` as 'filter30'
    )})`;

    // Use canonical server summary!
    const netExpenses = this.data.summary.net_expenses_piasters;
    byId('filtered-total-badge').textContent = formatMoney(netExpenses, lang, cur);

    byId('spending-income-val').textContent = formatMoney(
      this.data.summary.income_piasters,
      lang,
      cur
    );
    const surplusRateStr =
      this.data.summary.surplus_rate_percent !== null
        ? ` (${formatDigitsForLang(this.data.summary.surplus_rate_percent, lang)}%)`
        : ` (${lang === 'ar' ? 'غير متاح' : 'N/A'})`;
    byId('spending-surplus-val').textContent =
      formatMoney(this.data.summary.surplus_piasters, lang, cur) + surplusRateStr;

    const bd = byId('category-breakdown');
    clearEl(bd);
    const positiveTotals = this.data.summary.category_totals.filter(
      (c) => c.net_piasters > 0
    );
    const breakdownBase = positiveTotals.reduce((s, c) => s + c.net_piasters, 0);

    for (const cat of this.data.summary.category_totals) {
      const label = lang === 'ar' ? cat.label_ar : cat.label_en;
      const pct =
        breakdownBase > 0 && cat.net_piasters > 0
          ? Math.min(100, Math.round((cat.net_piasters / breakdownBase) * 100))
          : 0;

      const row = createEl('div', { attrs: { style: 'margin-bottom:8px;' } }, [
        createEl(
          'div',
          {
            attrs: {
              style: 'display:flex;justify-content:space-between;font-size:13px;'
            }
          },
          [
            createEl('span', { text: label }),
            createEl('span', {
              text: `${formatMoney(cat.net_piasters, lang, cur)} (${formatDigitsForLang(pct, lang)}%)`
            })
          ]
        ),
        createEl('div', { className: 'progress-wrap', attrs: { style: 'height:7px;' } }, [
          createEl('div', {
            className: 'progress-bar',
            attrs: { style: `width:${pct}%` }
          })
        ])
      ]);
      bd.appendChild(row);
    }

    const expList = byId('expenses-list');
    clearEl(expList);
    const filtered = this.getFilteredTransactions(filterDays);
    if (!filtered.length) {
      expList.appendChild(
        createEl('p', {
          text: t(lang, 'noExpenses'),
          attrs: {
            style: 'color:var(--text-muted);font-size:14px;text-align:center;padding:12px;'
          }
        })
      );
      return;
    }

    const kindKeys: Record<TransactionKind, I18nKey> = {
      opening: 'kindOpening',
      income: 'kindIncome',
      expense: 'kindExpense',
      refund: 'kindRefund',
      transfer: 'kindTransfer',
      transfer_fee: 'kindTransferFee'
    };

    for (const tx of filtered) {
      const title = this.getTransactionTitle(tx);
      const isPositive = tx.kind === 'income' || tx.kind === 'opening' || tx.kind === 'refund';
      const isTransfer = tx.kind === 'transfer';
      const prefix = isTransfer ? '⇄ ' : isPositive ? '+ ' : '- ';
      const kindBadgeText =
        tx.state === 'voided' ? t(lang, 'voidedBadge') : t(lang, kindKeys[tx.kind]);

      const rightControls: HTMLElement[] = [
        createEl('div', {
          className: `tx-amount ${isTransfer ? 'transfer' : isPositive ? 'positive' : ''}`,
          text: `${prefix}${formatMoney(tx.amount_piasters, lang, cur)}`
        })
      ];

      if (tx.state === 'active') {
        if (tx.kind !== 'transfer') {
          rightControls.push(
            createEl('button', {
              className: 'btn btn-secondary btn-sm',
              text: t(lang, 'editBtn'),
              onClick: () => this.openEditTxModal(tx)
            })
          );
        }
        rightControls.push(
          createEl('button', {
            className: 'btn btn-danger btn-sm',
            text: t(lang, 'voidBtn'),
            onClick: () => this.confirmVoidTransaction(tx)
          })
        );
      }

      const row = createEl(
        'div',
        { className: `tx-row ${tx.state === 'voided' ? 'voided' : ''}` },
        [
          createEl('div', {}, [
            createEl('div', { className: 'tx-cat', text: title }),
            createEl('div', {
              className: 'tx-meta',
              text: `${formatDayDate(tx.business_date, lang)} • ${kindBadgeText}${tx.note ? ` • ${tx.note}` : ''}`
            })
          ]),
          createEl('div', { className: 'tx-right' }, rightControls)
        ]
      );
      expList.appendChild(row);
    }
  }

  private renderWishlist(): void {
    if (!this.data) return;
    const lang = this.getLang();
    const cur = this.getCurrency();
    byId('wishlist-total-saved').textContent = formatMoney(
      this.data.summary.total_goal_saved_piasters,
      lang,
      cur
    );
    byId('wishlist-total-remaining').textContent = formatMoney(
      this.data.summary.total_goal_remaining_piasters,
      lang,
      cur
    );

    const listEl = byId('goals-list');
    clearEl(listEl);
    if (!this.data.goals.length) {
      listEl.appendChild(
        createEl('p', {
          text: t(lang, 'noGoals'),
          attrs: {
            style: 'color:var(--text-muted);font-size:14px;text-align:center;padding:12px;'
          }
        })
      );
      return;
    }

    const prioLabels: Record<GoalPriority, string> = {
      high: t(lang, 'prioHigh'),
      medium: t(lang, 'prioMed'),
      low: t(lang, 'prioLow')
    };

    const cashAcc = this.data.accounts.find((a) => a.kind === 'cash');

    for (const g of this.data.goals) {
      const pct = Math.min(100, Math.round((g.saved_piasters / g.target_piasters) * 100));
      const remaining = Math.max(0, g.target_piasters - g.saved_piasters);

      const box = createEl('div', { className: 'item-box' }, [
        createEl('div', { className: 'item-top' }, [
          createEl('div', {}, [
            createEl('strong', { text: g.name }),
            document.createTextNode(' '),
            createEl('span', { className: 'badge badge-ok', text: prioLabels[g.priority] })
          ]),
          createEl('div', {
            text: formatMoney(g.target_piasters, lang, cur),
            attrs: { style: 'font-weight:800;color:var(--primary);' }
          })
        ]),
        createEl('div', { className: 'progress-wrap' }, [
          createEl('div', { className: 'progress-bar', attrs: { style: `width:${pct}%` } })
        ]),
        createEl(
          'div',
          {
            attrs: {
              style:
                'display:flex;justify-content:space-between;font-size:13px;color:var(--text-muted);margin-bottom:10px;'
            }
          },
          [
            createEl('span', {
              text: `${t(lang, 'savedLabel')} ${formatMoney(g.saved_piasters, lang, cur)} (${formatDigitsForLang(pct, lang)}%)`
            }),
            createEl('span', {
              text: `${t(lang, 'remainingLabel')} ${formatMoney(remaining, lang, cur)}`
            })
          ]
        ),
        createEl('div', { attrs: { style: 'display:flex;gap:8px;flex-wrap:wrap;' } }, [
          createEl('button', {
            className: 'btn btn-sm',
            text: t(lang, 'addSaveBtn'),
            onClick: () => this.openAddSavingsModal(g.id)
          }),
          createEl('button', {
            className: 'btn btn-secondary btn-sm',
            text: t(lang, 'purchasedBtn'),
            onClick: () => {
              const msg =
                lang === 'ar'
                  ? `تسجيل "${g.name}" كمصروف؟`
                  : `Log "${g.name}" as expense?`;
              this.showAppConfirm(
                msg,
                async () => {
                  if (!cashAcc) return;
                  await markGoalPurchasedRpc({
                    idempotencyKey: generateIdempotencyKey(),
                    goalId: g.id,
                    accountId: cashAcc.id,
                    businessDate: this.todayStr()
                  });
                  await this.reloadFromServer();
                  this.showSavePopup();
                },
                true
              );
            }
          }),
          createEl('button', {
            className: 'btn btn-danger btn-sm',
            text: '✕',
            onClick: () =>
              this.showAppConfirm(t(lang, 'deleteConfirm'), async () => {
                await archiveGoal(this.userId!, g.id);
                await this.reloadFromServer();
                this.showSavePopup(t(lang, 'deletedSuccess'), true);
              })
          })
        ])
      ]);
      listEl.appendChild(box);
    }
  }

  private renderCustomPeriod(): void {
    if (!this.data) return;
    const lang = this.getLang();
    const cur = this.getCurrency();
    const selectedDay = this.data.profile.selected_day || this.todayStr();
    byId<HTMLInputElement>('selected-day-date').value = selectedDay;
    const cpDate = byId<HTMLInputElement>('cp-item-date');
    if (!cpDate.value) cpDate.value = selectedDay;

    const items = this.data.dailyPurchases.filter((p) => p.business_date === selectedDay);
    const total = items.reduce((s, p) => s + p.amount_piasters, 0);

    byId('custom-period-total').textContent = formatMoney(total, lang, cur);
    byId('period-days-count').textContent =
      lang === 'ar'
        ? `اليوم المحدد: ${formatDayDate(selectedDay, lang)} | عدد المشتريات: ${formatDigitsForLang(items.length, lang)}`
        : `Selected Day: ${formatDayDate(selectedDay, lang)} | Items: ${items.length}`;

    const listEl = byId('custom-purchases-list');
    clearEl(listEl);
    if (!items.length) {
      listEl.appendChild(
        createEl('p', {
          text: t(lang, 'noCustomPurchases'),
          attrs: {
            style: 'color:var(--text-muted);font-size:14px;text-align:center;padding:12px;'
          }
        })
      );
      return;
    }

    for (const p of items) {
      listEl.appendChild(
        createEl('div', { className: 'tx-row' }, [
          createEl('div', {}, [
            createEl('div', { className: 'tx-cat', text: p.item_name }),
            createEl('div', {
              className: 'tx-meta',
              text: `📅 ${formatDayDate(p.business_date, lang)}`
            })
          ]),
          createEl('div', { className: 'tx-right' }, [
            createEl('div', {
              className: 'tx-amount',
              text: formatMoney(p.amount_piasters, lang, cur),
              attrs: { style: 'color:var(--purple);' }
            }),
            createEl('button', {
              className: 'btn btn-danger btn-sm',
              text: '✕',
              onClick: () =>
                this.showAppConfirm(t(lang, 'deleteConfirm'), async () => {
                  await deleteDailyPurchase(this.userId!, p.id);
                  await this.reloadFromServer();
                  this.showSavePopup(t(lang, 'deletedSuccess'), true);
                })
            })
          ])
        ])
      );
    }
  }
}
