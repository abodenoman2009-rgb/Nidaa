import React, { useEffect, useState } from 'react';
import { Globe, Lock, Mail, Moon, ShieldCheck, Sun, User, Video } from 'lucide-react';
import { ApiError, api, setAuthToken } from '../lib/api';
import { getCopy } from '../shared/i18n';
import type { Language, ThemeMode, UserAccount } from '../shared/types';
import { PWAInstallButton } from './PWAInstallButton';

type AuthMode = 'login' | 'register' | 'forgot' | 'reset';

interface AuthViewProps {
  lang: Language;
  theme: ThemeMode;
  onToggleLang: () => void;
  onToggleTheme: () => void;
  onAuthenticated: (user: UserAccount) => void;
}

export const AuthView: React.FC<AuthViewProps> = ({
  lang,
  theme,
  onToggleLang,
  onToggleTheme,
  onAuthenticated,
}) => {
  const t = getCopy(lang);
  const [mode, setMode] = useState<AuthMode>('login');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const mapApiError = (err: unknown): string => {
    if (err instanceof ApiError) {
      switch (err.code) {
        case 'INVALID_CREDENTIALS':
          return lang === 'ar'
            ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة. إذا لم يكن لديك حساب بعد، اضغط على «إنشاء الحساب» أدناه.'
            : 'Invalid email or password. If you do not have an account yet, click Create account below.';
        case 'EMAIL_ALREADY_EXISTS':
          return lang === 'ar'
            ? 'هذا البريد الإلكتروني مسجل مسبقاً.'
            : 'An account with this email already exists.';
        case 'EMAIL_USES_PASSWORD':
          return lang === 'ar'
            ? 'هذا البريد مسجل بكلمة مرور. سجّل الدخول بالبريد وكلمة المرور.'
            : 'This email is registered with a password. Sign in with email and password.';
        case 'GOOGLE_NOT_CONFIGURED':
          return lang === 'ar'
            ? 'تسجيل الدخول عبر Google غير مُفعّل على الخادم بعد.'
            : 'Google Sign-In is not configured on the server yet.';
        case 'GOOGLE_EMAIL_UNVERIFIED':
        case 'GOOGLE_FAILED':
          return lang === 'ar'
            ? 'تعذر إكمال تسجيل الدخول عبر Google.'
            : 'Could not complete Google Sign-In.';
        case 'WEAK_PASSWORD':
          return t.auth.passwordHint;
        case 'RATE_LIMITED':
          return lang === 'ar'
            ? 'محاولات كثيرة جداً. يرجى الانتظار قليلاً ثم المحاولة.'
            : 'Too many attempts. Please wait a moment and try again.';
        default:
          return t.common.errorGeneric;
      }
    }
    return t.common.errorGeneric;
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setBusy(true);
    try {
      const res = await api.login({ email, password });
      setAuthToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(mapApiError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfoMessage(null);
    setBusy(true);
    try {
      const res = await api.register({ fullName, email, password });
      setAuthToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(mapApiError(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('auth_error');
    if (code) {
      setError(mapApiError(new ApiError(400, code)));
      window.history.replaceState(null, '', window.location.pathname);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleGoogleLogin = () => {
    setError(null);
    setBusy(true);
    window.location.href = '/api/auth/google';
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex flex-col">
      {/* Top Bar */}
      <header className="w-full max-w-6xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5 shrink-0">
          <div className="w-9 h-9 rounded-xl bg-teal-600 text-white flex items-center justify-center">
            <Video className="w-5 h-5" />
          </div>
          <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap">
            {t.appName}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <PWAInstallButton lang={lang} />
          <button
            type="button"
            onClick={onToggleLang}
            aria-label={lang === 'ar' ? 'Switch to English' : 'التبديل إلى العربية'}
            className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <Globe className="w-4 h-4 shrink-0" />
            <span>{lang === 'ar' ? 'EN' : 'عربي'}</span>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? t.settings.lightMode : t.settings.darkMode}
            className="min-h-[40px] min-w-[40px] rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center transition-colors"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Main Split Container */}
      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-6 lg:py-10 grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
        {/* Editorial Backdrop Panel (Desktop) */}
        <section className="hidden lg:flex lg:col-span-6 relative rounded-3xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-900">
          <img
            src="/src/assets/images/auth_studio_backdrop_1795988446631.jpg"
            alt={t.appTagline}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover opacity-85"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-slate-950/90 via-slate-950/40 to-transparent p-8 flex flex-col justify-end gap-5">
            <h1 className="text-3xl font-bold text-white leading-tight [text-wrap:balance]">
              {t.appTagline}
            </h1>
            <ul className="space-y-2.5 text-sm text-slate-200">
              <li className="flex items-center gap-2.5">
                <ShieldCheck className="w-4 h-4 text-teal-400 shrink-0" />
                <span>{t.auth.featureEndToEnd}</span>
              </li>
              <li className="flex items-center gap-2.5">
                <Globe className="w-4 h-4 text-teal-400 shrink-0" />
                <span>{t.auth.featureGlobal}</span>
              </li>
              <li className="flex items-center gap-2.5">
                <User className="w-4 h-4 text-teal-400 shrink-0" />
                <span>{t.auth.featurePrivate}</span>
              </li>
            </ul>
          </div>
        </section>

        {/* Auth Form Panel */}
        <section className="lg:col-span-6 flex items-center justify-center">
          <div className="w-full max-w-md rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 space-y-6">
            <div className="space-y-1.5">
              <h2 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
                {mode === 'login' && t.auth.signInTitle}
                {mode === 'register' && t.auth.registerTitle}
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                {mode === 'login' && t.auth.signInSubtitle}
                {mode === 'register' && t.auth.registerSubtitle}
              </p>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/50 px-4 py-3 text-sm text-red-700 dark:text-red-300"
              >
                {error}
              </div>
            )}

            {infoMessage && (
              <div
                role="status"
                className="rounded-xl border border-teal-200 dark:border-teal-900/60 bg-teal-50 dark:bg-teal-950/50 px-4 py-3 text-sm text-teal-800 dark:text-teal-200"
              >
                {infoMessage}
              </div>
            )}

            {mode === 'login' && (
              <form onSubmit={handleLogin} className="space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="login-email"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    {t.auth.email}
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-slate-400 absolute top-3.5 start-3.5 pointer-events-none" />
                    <input
                      id="login-email"
                      type="email"
                      required
                      autoComplete="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="w-full min-h-[44px] ps-10 pe-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="login-password"
                      className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                    >
                      {t.auth.password}
                    </label>
                  </div>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-400 absolute top-3.5 start-3.5 pointer-events-none" />
                    <input
                      id="login-password"
                      type="password"
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full min-h-[44px] ps-10 pe-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full min-h-[44px] rounded-xl bg-teal-600 hover:bg-teal-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors"
                >
                  {busy ? t.common.loading : t.auth.signInBtn}
                </button>

                <div className="flex items-center gap-3 text-xs text-slate-400">
                  <span className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                  <span>{t.auth.orDivider}</span>
                  <span className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={handleGoogleLogin}
                  className="w-full min-h-[44px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-sm font-medium transition-colors"
                >
                  {t.auth.googleBtn}
                </button>

                <p className="text-center text-xs text-slate-600 dark:text-slate-400 pt-1">
                  {t.auth.noAccount}{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setInfoMessage(null);
                      setMode('register');
                    }}
                    className="font-semibold text-teal-700 dark:text-teal-400 hover:underline"
                  >
                    {t.auth.registerBtn}
                  </button>
                </p>
              </form>
            )}

            {mode === 'register' && (
              <form onSubmit={handleRegister} className="space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="reg-name"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    {t.auth.fullName}
                  </label>
                  <input
                    id="reg-name"
                    type="text"
                    required
                    minLength={2}
                    maxLength={80}
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="reg-email"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    {t.auth.email}
                  </label>
                  <input
                    id="reg-email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="reg-password"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                  >
                    {t.auth.password}
                  </label>
                  <input
                    id="reg-password"
                    type="password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {t.auth.passwordHint}
                  </p>
                </div>

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full min-h-[44px] rounded-xl bg-teal-600 hover:bg-teal-700 disabled:opacity-60 text-white text-sm font-semibold transition-colors"
                >
                  {busy ? t.common.loading : t.auth.registerBtn}
                </button>

                <p className="text-center text-xs text-slate-600 dark:text-slate-400 pt-1">
                  {t.auth.haveAccount}{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setError(null);
                      setMode('login');
                    }}
                    className="font-semibold text-teal-700 dark:text-teal-400 hover:underline"
                  >
                    {t.auth.signInBtn}
                  </button>
                </p>
              </form>
            )}
          </div>
        </section>
      </main>
    </div>
  );
};
