import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  BellRing,
  Globe,
  LogOut,
  Moon,
  Shield,
  Smartphone,
  Sun,
  Upload,
} from 'lucide-react';
import { ApiError, api } from '../lib/api';
import { getCopy } from '../shared/i18n';
import { validateUsername } from '../shared/validation';
import type {
  DeviceRecord,
  Language,
  SessionSummary,
  ThemeMode,
  UserAccount,
} from '../shared/types';
import { PWAInstallButton } from './PWAInstallButton';

const PRESET_AVATARS = [
  '/src/assets/images/avatar_portrait_one_1795988447085.jpg',
  '/src/assets/images/avatar_portrait_two_1795988445658.jpg',
  '/src/assets/images/avatar_portrait_three_1795988447605.jpg',
];

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

interface SettingsViewProps {
  lang: Language;
  theme: ThemeMode;
  currentUser: UserAccount;
  sessions: SessionSummary[];
  devices: DeviceRecord[];
  onToggleLang: () => void;
  onToggleTheme: () => void;
  onUserUpdated: (user: UserAccount) => void;
  onRefreshAccount: () => void;
  onLogout: () => void;
  onLogoutAll: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  lang,
  theme,
  currentUser,
  sessions,
  devices,
  onToggleLang,
  onToggleTheme,
  onUserUpdated,
  onRefreshAccount,
  onLogout,
  onLogoutAll,
}) => {
  const t = getCopy(lang);
  const [displayName, setDisplayName] = useState(currentUser.displayName);
  const [username, setUsername] = useState(currentUser.username);
  const [avatarUrl, setAvatarUrl] = useState(currentUser.avatarUrl);
  const [allowCallsFrom, setAllowCallsFrom] = useState(currentUser.allowCallsFrom);
  const [showOnlineStatus, setShowOnlineStatus] = useState(currentUser.showOnlineStatus);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [pushStatus, setPushStatus] = useState<'idle' | 'enabled' | 'unsupported'>('idle');
  const avatarInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDisplayName(currentUser.displayName);
    setUsername(currentUser.username);
    setAvatarUrl(currentUser.avatarUrl);
    setAllowCallsFrom(currentUser.allowCallsFrom);
    setShowOnlineStatus(currentUser.showOnlineStatus);
  }, [currentUser]);

  const mapProfileError = (err: unknown): string => {
    if (err instanceof ApiError) {
      if (err.code === 'USERNAME_ALREADY_EXISTS') {
        return lang === 'ar'
          ? 'اسم المستخدم محجوز بالفعل، يرجى اختيار اسم آخر.'
          : 'This username is already taken. Please choose another one.';
      }
      if (err.code === 'INVALID_USERNAME') {
        return lang === 'ar'
          ? 'اسم المستخدم غير صالح. استخدم 3 إلى 24 حرفاً إنجليزياً أو أرقاماً أو _ فقط.'
          : 'Invalid username. Use 3–24 English letters, numbers, or underscores only.';
      }
      if (err.code === 'INVALID_DISPLAY_NAME') {
        return lang === 'ar'
          ? 'الاسم الظاهر يجب أن يكون بين حرفين و80 حرفاً.'
          : 'Display name must be between 2 and 80 characters.';
      }
    }
    return t.common.errorGeneric;
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileError(null);
    setSavedNotice(false);

    const validUsername = validateUsername(username);
    if (!validUsername) {
      setProfileError(
        lang === 'ar'
          ? 'اسم المستخدم غير صالح. استخدم 3 إلى 24 حرفاً إنجليزياً أو أرقاماً أو _ فقط.'
          : 'Invalid username. Use 3–24 English letters, numbers, or underscores only.'
      );
      return;
    }

    setSaving(true);
    try {
      const { user } = await api.updateProfile({
        displayName,
        username: validUsername,
        avatarUrl,
        allowCallsFrom,
        showOnlineStatus,
      });
      onUserUpdated(user);
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 2000);
    } catch (err) {
      setProfileError(mapProfileError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const uploaded = await api.uploadFile(file, { isAvatar: true });
    setAvatarUrl(uploaded.url);
    const { user } = await api.updateProfile({ avatarUrl: uploaded.url });
    onUserUpdated(user);
  };

  const handleEnablePush = async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setPushStatus('unsupported');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      setPushStatus('unsupported');
      return;
    }
    try {
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api.getVapidKey();
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
      });
      await api.subscribePush(sub.toJSON());
      setPushStatus('enabled');
    } catch {
      setPushStatus('unsupported');
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    await api.revokeSession(sessionId);
    onRefreshAccount();
  };

  return (
    <div className="p-4 sm:p-6 max-w-3xl mx-auto space-y-6">
      <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
        {t.settings.title}
      </h2>

      {/* Profile & Privacy Form */}
      <form
        onSubmit={handleSaveProfile}
        className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5"
      >
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          {t.settings.profileSection}
        </h3>

        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <img
            src={avatarUrl}
            alt={currentUser.displayName}
            referrerPolicy="no-referrer"
            className="w-16 h-16 rounded-full object-cover shrink-0 bg-slate-200 dark:bg-slate-800"
          />
          <div className="space-y-2">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {currentUser.email} ·{' '}
              <span dir="ltr" className="font-mono">
                @{currentUser.username}
              </span>
            </p>
            <div className="flex items-center gap-2 flex-wrap">
              {PRESET_AVATARS.map((src, idx) => (
                <button
                  key={src}
                  type="button"
                  aria-label={`${t.settings.chooseAvatar} ${idx + 1}`}
                  onClick={() => setAvatarUrl(src)}
                  className={`w-10 h-10 rounded-full overflow-hidden border-2 transition-colors ${
                    avatarUrl === src ? 'border-teal-600' : 'border-transparent'
                  }`}
                >
                  <img
                    src={src}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                </button>
              ))}
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/*"
                onChange={(e) => void handleAvatarUpload(e)}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => avatarInputRef.current?.click()}
                className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 flex items-center gap-1.5"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{t.settings.uploadAvatar}</span>
              </button>
            </div>
          </div>
        </div>

        {profileError && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/50 px-4 py-3 text-xs text-red-700 dark:text-red-300"
          >
            {profileError}
          </div>
        )}

        <div className="space-y-1.5">
          <label
            htmlFor="settings-display-name"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300"
          >
            {t.settings.displayName}
          </label>
          <input
            id="settings-display-name"
            type="text"
            required
            minLength={2}
            maxLength={80}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="w-full min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="settings-username"
            className="block text-xs font-medium text-slate-700 dark:text-slate-300"
          >
            {t.settings.username}
          </label>
          <div className="relative" dir="ltr">
            <span className="absolute top-3 start-3.5 text-sm font-mono text-slate-400 pointer-events-none">
              @
            </span>
            <input
              id="settings-username"
              type="text"
              required
              minLength={3}
              maxLength={24}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full min-h-[44px] ps-8 pe-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
            />
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {t.settings.usernameHint}
          </p>
        </div>

        <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-4">
          <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
            <Shield className="w-4 h-4 text-teal-600" />
            <span>{t.settings.privacySection}</span>
          </h4>

          <div className="space-y-1.5">
            <label
              htmlFor="privacy-allow-calls"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              {t.settings.allowCallsFrom}
            </label>
            <select
              id="privacy-allow-calls"
              value={allowCallsFrom}
              onChange={(e) =>
                setAllowCallsFrom(e.target.value === 'friends' ? 'friends' : 'everyone')
              }
              className="w-full min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm"
            >
              <option value="everyone">{t.settings.everyone}</option>
              <option value="friends">{t.settings.friendsOnly}</option>
            </select>
          </div>

          <label className="flex items-center justify-between gap-3 cursor-pointer min-h-[44px]">
            <span className="text-sm text-slate-700 dark:text-slate-300">
              {t.settings.showOnlineStatus}
            </span>
            <input
              type="checkbox"
              checked={showOnlineStatus}
              onChange={(e) => setShowOnlineStatus(e.target.checked)}
              className="w-5 h-5 accent-teal-600 rounded"
            />
          </label>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="submit"
            disabled={saving}
            className="min-h-[44px] px-5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-sm font-medium transition-colors"
          >
            {saving ? t.common.loading : t.settings.saveProfile}
          </button>
          {savedNotice && (
            <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
              {t.settings.saved}
            </span>
          )}
        </div>
      </form>

      {/* Appearance & Language */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          {t.settings.appearanceSection}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={onToggleTheme}
            className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium text-slate-800 dark:text-slate-100 flex items-center justify-between"
          >
            <span>{t.settings.themeLabel}</span>
            <span className="flex items-center gap-1.5 text-teal-700 dark:text-teal-400">
              {theme === 'dark' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
              <span>{theme === 'dark' ? t.settings.darkMode : t.settings.lightMode}</span>
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleLang}
            className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium text-slate-800 dark:text-slate-100 flex items-center justify-between"
          >
            <span>{t.settings.languageLabel}</span>
            <span className="flex items-center gap-1.5 text-teal-700 dark:text-teal-400">
              <Globe className="w-4 h-4" />
              <span>{lang === 'ar' ? 'العربية (RTL)' : 'English (LTR)'}</span>
            </span>
          </button>
        </div>
      </section>

      {/* Notifications & PWA */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <Bell className="w-4 h-4 text-teal-600" />
          <span>{t.settings.notificationsSection}</span>
        </h3>

        <div className="flex flex-col sm:flex-row gap-3">
          <button
            type="button"
            onClick={() => void handleEnablePush()}
            className="min-h-[44px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium text-slate-800 dark:text-slate-100 flex items-center justify-center gap-2"
          >
            <BellRing className="w-4 h-4 text-teal-600" />
            <span>{t.settings.enablePush}</span>
          </button>
          <PWAInstallButton lang={lang} variant="full" />
        </div>

        {pushStatus === 'enabled' && (
          <p className="text-xs text-emerald-600 dark:text-emerald-400">{t.settings.pushEnabled}</p>
        )}
        {pushStatus === 'unsupported' && (
          <p className="text-xs text-amber-600 dark:text-amber-400">{t.settings.pushUnsupported}</p>
        )}

        <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
          {t.settings.iosPushNote}
        </p>
      </section>

      {/* Active Sessions & Devices */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-teal-600" />
            <span>
              {t.settings.sessionsSection} ({sessions.length})
            </span>
          </h3>

          <button
            type="button"
            onClick={onLogoutAll}
            className="min-h-[40px] px-3.5 rounded-xl border border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 text-xs font-medium whitespace-nowrap shrink-0"
          >
            {t.settings.logoutAll}
          </button>
        </div>

        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {sessions.map((s) => (
            <div key={s.id} className="py-3 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                  {s.userAgent}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {s.ipAddress}
                  {s.current ? ` · ${t.settings.currentDevice}` : ''}
                </p>
              </div>
              {!s.current && (
                <button
                  type="button"
                  onClick={() => void handleRevokeSession(s.id)}
                  className="min-h-[36px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 shrink-0"
                >
                  {t.settings.revokeSession}
                </button>
              )}
            </div>
          ))}
        </div>

        {devices.length > 0 && (
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {devices.map((d) => `${d.platform} (${d.label})`).join(' · ')}
          </p>
        )}

        <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
          <button
            type="button"
            onClick={onLogout}
            className="min-h-[44px] px-4 rounded-xl bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-sm font-medium flex items-center gap-2"
          >
            <LogOut className="w-4 h-4" />
            <span>{t.settings.logout}</span>
          </button>
        </div>
      </section>
    </div>
  );
};
