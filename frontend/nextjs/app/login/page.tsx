"use client";
import { notify, useFeedback } from "@/components/feedback";
import { useTranslations } from "next-intl";
import { useLocaleTools } from "@/lib/i18n/hooks";


import * as React from "react";
import { useDeferredAction } from "@/components/ui-loader/use-deferred-action";
import { useNavigationRouter as useRouter } from "@/components/ui-loader/use-navigation-router";
import Link from "@/components/ui-loader/navigation-link";
import { AuthShell } from "@/components/auth/auth-shell";
import { GoogleAuthFlow } from "@/components/auth/google-auth-flow";
import { Input } from "@/components/ui/input";
import { authApi } from "@/lib/api";
import { sanitizeRedirect, withRedirect } from "@/lib/url-safety";

export default function LoginPage() {
  const t = useTranslations();
  const { errorMessage } = useLocaleTools();
  const router = useRouter();
  const startAction = useDeferredAction();
  const [identifier, setIdentifier] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [error, setError] = React.useState<unknown>(null);
  const [redirectTarget, setRedirectTarget] = React.useState("");
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    setRedirectTarget(sanitizeRedirect(new URLSearchParams(window.location.search).get("redirect"), ""));
  }, []);
  useFeedback(error ? (typeof error === "string" && t.has(error) ? t(error) : errorMessage(error)) : null);
  const [loading, setLoading] = React.useState(false);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    const task = startAction();
    setError(null);
    if (!identifier.trim() || !password) {
      setError("auth.validation.credentialsRequired");
      return;
    }
    const normalizedIdentifier = identifier.trim().replace(/[\s()-]/g, "");
    if (!/^(?:0\d{9}|\+[1-9]\d{7,14})$/.test(normalizedIdentifier)
      && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier.trim())) {
      setError("auth.validation.phoneOrEmail");
      return;
    }
    setLoading(true);
    try {
      await authApi.login({ email: identifier.includes("@") ? identifier.trim() : normalizedIdentifier, password });
      if (!task.isCurrent()) return;
      notify.success(t("common.feedback.signedIn"));
      const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
      router.push(sanitizeRedirect(params?.get("redirect"), "/account"));
    } catch (err) {
      if (!task.isCurrent()) return;

      setError(err);
    } finally {
      if (task.isCurrent()) setLoading(false);
    }
  };

  return (
    <AuthShell
      title={t("auth.login.title")}
      subtitle={t("auth.login.description")}
    >
      <GoogleAuthFlow>
        <form className="auth-form" onSubmit={onSubmit} noValidate>
          {Boolean(error) && (
            <div className="form-error" role="alert">
              {typeof error === "string" && t.has(error) ? t(error) : errorMessage(error)}
            </div>
          )}
          <Input
            label={t("auth.fields.loginIdentifier")}
            type="text"
            autoComplete="username"
            placeholder={t("auth.fields.loginPlaceholder")}
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            required
          />
          <Input
            label={t("auth.fields.password")}
            type="password"
            autoComplete="current-password"
            placeholder="••••••••"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <div className="auth-links">
            <Link href={withRedirect("/forgot-password", redirectTarget)}>{t("auth.login.forgotPassword")}</Link>
          </div>
          <button
            type="submit"
            className="btn-primary btn-block"
            disabled={loading}
          >
            {loading ? t("auth.login.loading") : t("auth.login.action")}
          </button>
          <span className="auth-footer-link">
            {t("auth.login.noAccount")}{" "}<Link href={withRedirect("/register", redirectTarget)}>{t("auth.login.signUp")}</Link>
          </span>
        </form>
      </GoogleAuthFlow>
    </AuthShell>
  );
}
