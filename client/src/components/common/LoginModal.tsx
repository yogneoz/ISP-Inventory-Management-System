import React, { useState, useEffect } from 'react';
import {
  Lock,
  Mail,
  ArrowRight,
  AlertCircle,
  AlertTriangle,
  Eye,
  EyeOff,
  Building2,
  UserCheck,
  KeyRound,
  CheckCircle2,
  ArrowLeft,
  Sparkles,
  Boxes,
  Network,
  ShieldCheck,
} from 'lucide-react';
import { Branch } from '../../types';
import { api } from '../../services/api';
import { LoginBackdrop } from './LoginBackdrop';
import { useUiLanguage, t, translateCommonError } from '../../i18n';

/**
 * The live block, kept across reloads. Rejections never extend a block, but a
 * reload would otherwise lose the countdown and invite another attempt.
 */
const LOGIN_LOCK_STORAGE_KEY = 'inventory_login_lock_until';

interface LoginModalProps {
  onLoginSuccess: (email: string, pass: string) => Promise<void>;
  onSetupSuperAdmin?: (data: { name: string; email: string; password: string; branchId?: string; setupToken?: string }) => Promise<void>;
  branches?: Branch[];
  /** Why the operator is seeing this screen, when it was not their choice (for
   *  example a demo-data clear that deleted the account they were signed in as). */
  notice?: string;
}

export const LoginModal: React.FC<LoginModalProps> = ({
  onLoginSuccess,
  onSetupSuperAdmin,
  branches = [],
  notice,
}) => {
  const [mode, setMode] = useState<'LOGIN' | 'FIRST_TIME_SETUP' | 'FORGOT_PASSWORD'>('LOGIN');
  
  // Login State
  const [language, setLanguage] = useUiLanguage();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);

  // Setup State
  const [setupName, setSetupName] = useState('');
  const [setupEmail, setSetupEmail] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupConfirmPassword, setSetupConfirmPassword] = useState('');
  const [setupBranchId, setSetupBranchId] = useState(branches[0]?.id || 'WH001');
  // One-time boot token (audit C1): printed in the server console at first
  // boot, or set as SETUP_TOKEN in .env. Required to create the first account.
  const [setupToken, setSetupToken] = useState('');

  // Forgot Password State
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotMsg, setForgotMsg] = useState<{ success: boolean; text: string } | null>(null);

  // General Status
  const [isFirstLaunch, setIsFirstLaunch] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // Sign-in throttling. The server reports attempts left after a failure and a
  // retry window on 429; warning before the cutoff is the point, and the
  // countdown releases the screen on its own so it is never a dead end.
  const [attemptsRemaining, setAttemptsRemaining] = useState<number | null>(null);
  const [lock, setLock] = useState<{ until: number; durationMs: number } | null>(() => {
    try {
      const raw = sessionStorage.getItem(LOGIN_LOCK_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return typeof parsed?.until === 'number' && parsed.until > Date.now() ? parsed : null;
    } catch {
      return null;
    }
  });
  const [clock, setClock] = useState(() => Date.now());

  // Check setup status on load
  useEffect(() => {
    async function checkStatus() {
      try {
        const st = await api.getSetupStatus();
        if (st.hasSuperAdmin && st.userCount > 0) {
          setIsFirstLaunch(false);
          setMode('LOGIN');
        } else if (st.isFirstLaunch || st.userCount === 0 || !st.hasSuperAdmin) {
          setIsFirstLaunch(true);
          setMode('FIRST_TIME_SETUP');
        } else {
          setIsFirstLaunch(false);
          setMode('LOGIN');
        }
      } catch (e) {
        setIsFirstLaunch(false);
        setMode('LOGIN');
      }
    }
    checkStatus();
  }, []);

  // One tick per second only while a block is live.
  useEffect(() => {
    if (!lock) return;
    const id = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, [lock]);

  const lockSecondsLeft = lock ? Math.max(0, Math.ceil((lock.until - clock) / 1000)) : 0;
  const isLocked = lockSecondsLeft > 0;

  // The block is the server's one-minute window. When it elapses the screen
  // unlocks itself; access is still decided by the server on the next attempt.
  useEffect(() => {
    if (!lock || lockSecondsLeft > 0) return;
    setLock(null);
    try {
      sessionStorage.removeItem(LOGIN_LOCK_STORAGE_KEY);
    } catch {
      /* private mode: nothing to clear */
    }
  }, [lock, lockSecondsLeft]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await onLoginSuccess(email, password);
      setAttemptsRemaining(null);
      setLock(null);
      try {
        sessionStorage.removeItem(LOGIN_LOCK_STORAGE_KEY);
      } catch {
        /* private mode: nothing to clear */
      }
    } catch (err: any) {
      const status = Number(err?.status);
      const retryAfterSec = Number(err?.retryAfterSec);
      const remaining = Number(err?.attemptsRemaining);
      if (status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
        // A throttle is not a credential error: show the countdown instead of
        // a red "invalid password" banner that suggests the password is wrong.
        const next = { until: Date.now() + retryAfterSec * 1000, durationMs: retryAfterSec * 1000 };
        setLock(next);
        setClock(Date.now());
        setAttemptsRemaining(0);
        setError('');
        try {
          sessionStorage.setItem(LOGIN_LOCK_STORAGE_KEY, JSON.stringify(next));
        } catch {
          /* private mode: the countdown still works for this page */
        }
        return;
      }
      if (Number.isFinite(remaining)) setAttemptsRemaining(remaining);
      setError(translateCommonError(err?.message, language) || t('error.invalidCredentials', language));
    } finally {
      setLoading(false);
    }
  };

  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (setupPassword !== setupConfirmPassword) {
      setError('Passwords do not match. Please verify your password entry.');
      return;
    }

    if (setupPassword.length < 4) {
      setError('Password must be at least 4 characters long.');
      return;
    }

    setLoading(true);
    try {
      if (onSetupSuperAdmin) {
        await onSetupSuperAdmin({
          name: setupName,
          email: setupEmail,
          password: setupPassword,
          branchId: setupBranchId,
          setupToken,
        });
      } else {
        await api.setupSuperAdmin({
          name: setupName,
          email: setupEmail,
          password: setupPassword,
          branchId: setupBranchId,
          setupToken,
        });
        await onLoginSuccess(setupEmail, setupPassword);
      }
    } catch (err: any) {
      setError(err.message || 'Failed to initialize Super Admin account.');
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setForgotMsg(null);
    setLoading(true);

    try {
      const res = await api.forgotPassword(forgotEmail);
      setForgotMsg({
        success: true,
        text: res.message,
      });
    } catch (err: any) {
      setError(err.message || 'Could not submit the reset request. Try again or contact your System Administrator.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-shell fixed inset-0 z-50 overflow-y-auto animate-in fade-in duration-200">
      <LoginBackdrop />
      <div className="relative flex min-h-full flex-col px-4 py-5 sm:px-8 lg:px-14">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 lg:hidden">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-300/80 bg-white/70 text-sm font-extrabold text-[#2b3470] backdrop-blur-sm dark:border-white/15 dark:bg-white/5 dark:text-white">
              ISP
            </div>
            <span className="text-sm font-extrabold tracking-tight text-[var(--app-heading)]">{t('login.mobileBrand', language)}</span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              data-language-toggle
              onClick={() => setLanguage(language === 'en' ? 'ne' : 'en')}
              title={t('language.switch', language)}
              className="rounded-full border border-slate-300/80 bg-white/70 px-3 py-1 text-[11px] font-bold text-slate-700 backdrop-blur-sm transition-colors hover:border-[#39418c]/50 hover:text-[#39418c] dark:border-white/15 dark:bg-white/5 dark:text-blue-50/90 dark:hover:text-white"
            >
              {t('nav.languageName', language)}
            </button>
            <div className="inline-flex items-center gap-2 rounded-full border border-slate-300/80 bg-white/60 px-3 py-1 text-[11px] font-semibold text-slate-600 backdrop-blur-sm dark:border-white/15 dark:bg-white/5 dark:text-blue-50/90">
              <span className="h-2 w-2 rounded-full bg-[#3f88a8] shadow-[0_0_8px_#5b97b3] dark:bg-[#5b97b3]" />
              {t('login.secure', language)}
            </div>
          </div>
        </div>

        <div className="flex flex-1 items-center py-4">
          <div className="mx-auto grid w-full max-w-6xl items-center gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,430px)] lg:gap-16">
            {/* Brand panel */}
            <div className="hidden lg:block">
              <div className="mb-8 inline-flex items-center gap-3">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-300/80 bg-white/70 text-lg font-extrabold text-[#2b3470] shadow-lg shadow-[#343a8c]/10 backdrop-blur-sm dark:border-white/15 dark:bg-white/5 dark:text-white dark:shadow-black/30">
                  ISP
                </div>
                <div>
                  <p className="text-xl font-extrabold tracking-tight text-[var(--app-heading)]">{t('login.brandName', language)}</p>
                  <p className="text-[11px] font-medium text-slate-600 dark:text-blue-100/85">{t('login.tagline', language)}</p>
                </div>
              </div>
              <h1 className="max-w-lg text-3xl font-extrabold leading-tight tracking-tight text-[var(--app-heading)] xl:text-4xl">
                {t('login.heroTitle', language)}
              </h1>
              <p className="mt-4 max-w-md text-sm leading-relaxed text-slate-600 dark:text-blue-100/85">
                {t('login.heroBody', language)}
              </p>
              <ul className="mt-7 space-y-3.5 text-sm text-slate-700 dark:text-blue-50/90">
                <li className="flex items-center gap-3">
                  <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-slate-300/80 bg-white/70 text-[#39418c] dark:border-white/15 dark:bg-white/5 dark:text-[#8fb3d6]">
                    <Boxes className="h-4 w-4" />
                  </span>
                  <span>{t('login.featureStock', language)}</span>
                </li>
                <li className="flex items-center gap-3">
                  <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-slate-300/80 bg-white/70 text-[#39418c] dark:border-white/15 dark:bg-white/5 dark:text-[#8fb3d6]">
                    <Network className="h-4 w-4" />
                  </span>
                  <span>{t('login.featureCustomers', language)}</span>
                </li>
                <li className="flex items-center gap-3">
                  <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-xl border border-slate-300/80 bg-white/70 text-[#39418c] dark:border-white/15 dark:bg-white/5 dark:text-[#8fb3d6]">
                    <ShieldCheck className="h-4 w-4" />
                  </span>
                  <span>{t('login.featureFinance', language)}</span>
                </li>
              </ul>
            </div>

            {/* Sign-in card */}
            <div className="login-card w-full max-w-md justify-self-center overflow-hidden rounded-3xl transition-all lg:max-w-none">
              <div className="px-6 pt-6 pb-1 sm:px-7">
                <h2 className="text-xl font-extrabold tracking-tight text-[var(--app-heading)]">
                  {mode === 'FIRST_TIME_SETUP'
                    ? 'Set up your workspace'
                    : mode === 'FORGOT_PASSWORD'
                      ? 'Reset your password'
                      : t('login.welcome', language)}
                </h2>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  {mode === 'FIRST_TIME_SETUP'
                    ? 'Create the first Super Admin account to activate the portal.'
                    : mode === 'FORGOT_PASSWORD'
                      ? 'Enter your account email to register a reset request.'
                      : t('login.subtitle', language)}
                </p>
                {mode === 'LOGIN' && (
                  <div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-slate-300/80 bg-white/70 px-2.5 py-1 text-[10px] font-semibold text-[#39418c] dark:border-[#405a7b]/60 dark:bg-[#1a2350]/60 dark:text-[#a9c4e6]">
                    <Building2 className="h-3 w-3" />
                    <span>{t('login.portalPill', language)}</span>
                  </div>
                )}
              </div>

        {/* Why they were signed out (e.g. their demo account was cleared) —
            shown before the first-launch banner, because it explains it. */}
        {notice && (
          <div className="mx-6 mt-4 rounded-xl bg-rose-500/10 border border-rose-500/20 px-4 py-3 flex items-start gap-2.5 text-xs text-rose-800 dark:text-rose-200">
            <AlertTriangle className="h-4 w-4 text-rose-500 flex-shrink-0 mt-0.5" />
            <p className="text-[11px] leading-relaxed">{notice}</p>
          </div>
        )}

        {/* First Time Launch Banner Alert */}
        {isFirstLaunch && mode === 'FIRST_TIME_SETUP' && (
          <div className="mx-6 mt-4 rounded-xl bg-amber-500/10 border border-amber-500/20 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-800 dark:text-amber-200">
            <Sparkles className="h-4 w-4 text-amber-500 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">First Time System Setup</p>
              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                No system users were detected. Create the initial Super Admin account below to activate full multi-branch access.
              </p>
            </div>
          </div>
        )}

        {/* MODE 1: LOGIN FORM */}
        {mode === 'LOGIN' && (
          <form onSubmit={handleLoginSubmit} className="px-6 pb-6 pt-4 space-y-4">
            {error && (
              <div
                id="login-error"
                role="alert"
                className="flex items-center gap-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 p-3 text-xs text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900 animate-in slide-in-from-top-1"
              >
                <AlertCircle className="h-4 w-4 flex-shrink-0 text-rose-600 dark:text-rose-400" />
                <span className="font-medium">{error}</span>
              </div>
            )}

            {!isLocked && attemptsRemaining !== null && attemptsRemaining <= 2 && (
              <div
                id="login-attempts-warning"
                role="status"
                className="flex items-start gap-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 p-3 text-xs text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-900"
              >
                <AlertTriangle className="h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
                <span className="font-medium leading-relaxed">
                  {attemptsRemaining === 0
                    ? 'No attempts left in this window — the next sign-in will be paused briefly.'
                    : attemptsRemaining === 1
                      ? '1 attempt left before sign-in pauses for a minute.'
                      : `${attemptsRemaining} attempts left before sign-in pauses for a minute.`}{' '}
                  An administrator can release the lock immediately from User Access &amp; Role Administration.
                </span>
              </div>
            )}

            {isLocked && lock && (
              <div
                id="login-locked"
                role="alert"
                aria-live="polite"
                className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40 p-3.5 space-y-2"
              >
                <div className="flex items-center gap-2 text-xs font-bold text-amber-900 dark:text-amber-100">
                  <Lock className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                  <span>Sign-in paused for a moment</span>
                </div>
                <p className="text-[11px] text-amber-800 dark:text-amber-200 leading-relaxed">
                  Too many attempts. You can try again in{' '}
                  <strong aria-label={`${lockSecondsLeft} seconds remaining`}>{lockSecondsLeft}s</strong>.
                </p>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-amber-200 dark:bg-amber-900">
                  <div
                    className="h-full rounded-full bg-amber-500 transition-all duration-1000 ease-linear"
                    style={{
                      width: `${Math.max(0, Math.min(100, ((lock.durationMs - lockSecondsLeft * 1000) / lock.durationMs) * 100))}%`,
                    }}
                  />
                </div>
                <p className="text-[10px] text-amber-700 dark:text-amber-300">
                  This is a temporary throttle, not a locked account. Someone with User Management access can release it immediately.
                </p>
              </div>
            )}

            <div>
              <label
                htmlFor="login-email"
                className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
              >
                {t('login.emailLabel', language)}
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  id="login-email"
                  type="email"
                  required
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? 'login-error' : undefined}
                  placeholder="user@example.com"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 pl-10 pr-3.5 py-2.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:bg-white dark:focus:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 transition-all font-medium"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="login-password"
                className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5"
              >
                {t('login.passwordLabel', language)}
              </label>
              <div className="relative">
                <Lock className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? 'login-error' : undefined}
                  placeholder="••••••••••••"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 pl-10 pr-10 py-2.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:bg-white dark:focus:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 transition-all font-medium"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={t(showPassword ? 'login.hidePassword' : 'login.showPassword', language)}
                  aria-pressed={showPassword}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors p-1"
                  title={t(showPassword ? 'login.hidePassword' : 'login.showPassword', language)}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <div className="mt-1.5 flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    setError('');
                    setMode('FORGOT_PASSWORD');
                  }}
                  className="text-[11px] font-bold text-[var(--app-link)] hover:underline cursor-pointer"
                >
                  {t('login.forgot', language)}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="h-4 w-4 cursor-pointer rounded border-slate-300 text-[#39418c] dark:border-slate-700"
                />
                <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
                  {t('login.keep', language)}
                </span>
              </label>
            </div>

            <button
              type="submit"
              disabled={loading || isLocked}
              aria-disabled={loading || isLocked}
              className="login-primary mt-2 w-full flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold transition-all cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed"
            >
              {isLocked ? (
                <span className="flex items-center gap-2">
                  <Lock className="h-4 w-4" />
                  <span>{t('login.retryIn', language, { seconds: lockSecondsLeft })}</span>
                </span>
              ) : loading ? (
                <span className="flex items-center gap-2">
                  <div className="h-4 w-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>{t('login.verifying', language)}</span>
                </span>
              ) : (
                <>
                  <span>{t('login.submit', language)}</span>
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>

          </form>
        )}

        {/* MODE 2: FIRST TIME SETUP (CREATE SUPER ADMIN) */}
        {mode === 'FIRST_TIME_SETUP' && (
          <form onSubmit={handleSetupSubmit} className="px-6 pb-6 pt-4 space-y-3.5">
            {/* The endpoint is public because the first account has to come
                from somewhere; this token is what proves the caller can reach
                the server. It is consumed by the first successful claim. */}
            <div>
              <label
                htmlFor="setup-token"
                className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1"
              >
                Setup Token
              </label>
              <div className="relative">
                <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  id="setup-token"
                  type="text"
                  required
                  autoComplete="off"
                  spellCheck={false}
                  value={setupToken}
                  onChange={(e) => setSetupToken(e.target.value)}
                  placeholder="Printed in the server console at first boot"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 pl-10 pr-3.5 py-2.5 text-xs font-mono text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:bg-white dark:focus:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 transition-all"
                />
              </div>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                Printed once in the server log at startup, or set <code>SETUP_TOKEN</code> in <code>.env</code>.
                Only someone with server access can read it.
              </p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode('LOGIN');
                }}
                className="flex items-center gap-1 text-[11px] font-bold text-[var(--app-link)] hover:underline cursor-pointer"
              >
                <ArrowLeft className="h-3 w-3" />
                <span>Back to Login</span>
              </button>
            </div>

            {error && (
              <div
                id="setup-error"
                role="alert"
                className="flex items-center gap-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 p-3 text-xs text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900 animate-in slide-in-from-top-1"
              >
                <AlertCircle className="h-4 w-4 flex-shrink-0 text-rose-600 dark:text-rose-400" />
                <span className="font-medium">{error}</span>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Super Admin Full Name *
              </label>
              <input
                type="text"
                required
                value={setupName}
                onChange={(e) => setSetupName(e.target.value)}
                placeholder="e.g. Full Name"
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 px-3.5 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Official Email Address *
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  type="email"
                  required
                  value={setupEmail}
                  onChange={(e) => setSetupEmail(e.target.value)}
                  placeholder="superadmin@example.com"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 pl-10 pr-3.5 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            {branches && branches.length > 0 && (
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Primary Headquarters Branch *
                </label>
                <select
                  value={setupBranchId}
                  onChange={(e) => setSetupBranchId(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 px-3.5 py-2 text-xs text-slate-900 dark:text-white focus:border-indigo-500 focus:outline-none"
                >
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Password *
                </label>
                <input
                  type="password"
                  required
                  value={setupPassword}
                  onChange={(e) => setSetupPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 px-3.5 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Confirm Password *
                </label>
                <input
                  type="password"
                  required
                  value={setupConfirmPassword}
                  onChange={(e) => setSetupConfirmPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 px-3.5 py-2 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <div className="rounded-xl border border-[#c7d0e6] bg-[#eef2fb] p-3 text-[11px] text-[#2c3566] dark:border-[#405a7b]/60 dark:bg-[#1a2350]/50 dark:text-[#a9c4e6]">
              <strong>Super Admin Credentials</strong> grant full system privileges across all branches, financial statement approval, user management, and stock audit overrides.
            </div>

            <button
              type="submit"
              disabled={loading}
              className="login-primary mt-2 w-full flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold transition-all cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed"
            >
              {loading ? (
                <span className="flex items-center gap-2">
                  <div className="h-4 w-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Creating Account & Provisioning...</span>
                </span>
              ) : (
                <>
                  <UserCheck className="h-4 w-4" />
                  <span>Create Super Admin & Launch Portal</span>
                </>
              )}
            </button>

            <div className="text-center pt-2">
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setMode('LOGIN');
                }}
                className="cursor-pointer text-xs text-slate-500 hover:text-[var(--app-link)] dark:text-slate-400"
              >
                Already have an account? <span className="font-bold underline">Sign In</span>
              </button>
            </div>
          </form>
        )}

        {/* MODE 3: FORGOT PASSWORD */}
        {mode === 'FORGOT_PASSWORD' && (
          <form onSubmit={handleForgotPasswordSubmit} className="px-6 pb-6 pt-4 space-y-4">
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setError('');
                  setForgotMsg(null);
                  setMode('LOGIN');
                }}
                className="flex items-center gap-1 text-[11px] font-bold text-[var(--app-link)] hover:underline cursor-pointer"
              >
                <ArrowLeft className="h-3 w-3" />
                <span>Back to Login</span>
              </button>
            </div>

            {error && (
              <div
                id="forgot-error"
                role="alert"
                className="flex items-center gap-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 p-3 text-xs text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900 animate-in slide-in-from-top-1"
              >
                <AlertCircle className="h-4 w-4 flex-shrink-0 text-rose-600 dark:text-rose-400" />
                <span className="font-medium">{error}</span>
              </div>
            )}

            {forgotMsg && (
              <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 p-4 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 space-y-2 animate-in zoom-in-95 duration-150">
                <div className="flex items-center gap-2 font-bold text-emerald-900 dark:text-emerald-100">
                  <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                  <span>Reset Request Registered!</span>
                </div>
                <p className="text-[11px] leading-relaxed">{forgotMsg.text}</p>
                <div className="pt-2 border-t border-emerald-200/60 dark:border-emerald-800/60 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  <strong>Tip:</strong> System Administrators and Managers can instantly issue a new password for your account inside the <em>User & Staff Management</em> control panel.
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
                Enter your Registered Official Email
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  type="email"
                  required
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  placeholder="e.g. user@example.com"
                  className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 pl-10 pr-3.5 py-2.5 text-xs text-slate-900 dark:text-white placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="login-primary w-full flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold transition-all cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed"
            >
              {loading ? (
                <span className="flex items-center gap-2">
                  <div className="h-4 w-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Verifying Account Email...</span>
                </span>
              ) : (
                <>
                  <span>Submit Reset Request</span>
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </form>
        )}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-1 pb-1 text-[11px] text-slate-500 sm:flex-row sm:items-center sm:justify-between dark:text-blue-100/70">
          <span>Multi-Branch Inventory &amp; Financial Control Portal · v1.0.0</span>
          <span>© 2026 ISP Inventory Management System</span>
        </div>
      </div>
    </div>
  );
};
