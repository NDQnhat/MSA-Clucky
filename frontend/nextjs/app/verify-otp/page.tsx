"use client";
import { useFeedback } from "@/components/feedback";
import { useTranslations } from "next-intl";
import { useLocaleTools } from "@/lib/i18n/hooks";


import * as React from "react";
import { useDeferredAction } from "@/components/ui-loader/use-deferred-action";
import { useSearchParams } from "next/navigation";
import { useNavigationRouter as useRouter } from "@/components/ui-loader/use-navigation-router";
import Link from "@/components/ui-loader/navigation-link";
import { AuthShell } from "@/components/auth/auth-shell";
import { authApi } from "@/lib/api";
import { Gift } from "lucide-react";
import { GuestPointsClaimPanel } from "@/components/account/guest-points-claim";

const OTP_LENGTH = 6;

function VerifyOtpForm() {
  const t = useTranslations();
  const { errorMessage } = useLocaleTools();
  const router = useRouter();
  const startDeferred = useDeferredAction();
  const params = useSearchParams();
  const phone = params.get("phone") ?? "";
  const [challengeId, setChallengeId] = React.useState(params.get("challengeId") ?? "");
  const [digits, setDigits] = React.useState<string[]>(
    Array(OTP_LENGTH).fill(""),
  );
  const [error, setError] = React.useState<unknown>(null);
  useFeedback(error ? (typeof error === "string" && t.has(error) ? t(error) : errorMessage(error)) : null);
  const [success, setSuccess] = React.useState<string | null>(null);
  useFeedback(success && t(success), "success");
  const [verified, setVerified] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [resending, setResending] = React.useState(false);
  const [cooldown, setCooldown] = React.useState(0);
  const inputsRef = React.useRef<Array<HTMLInputElement | null>>([]);

  React.useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown((c) => c - 1), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const setDigit = (i: number, val: string) => {
    const v = val.replace(/\D/g, "").slice(-1);
    setDigits((d) => {
      const next = [...d];
      next[i] = v;
      return next;
    });
    if (v && i < OTP_LENGTH - 1) inputsRef.current[i + 1]?.focus();
  };

  const onKeyDown = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !digits[i] && i > 0)
      inputsRef.current[i - 1]?.focus();
  };

  const otp = digits.join("");

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || resending) return;
    const task = startDeferred();
    setError(null);
    setSuccess(null);
    if (!/^(0\d{9}|\+[1-9]\d{7,14})$/.test(phone) || !challengeId) {
      setError("auth.validation.registrationChallengeRequired");
      return;
    }
    if (otp.length !== OTP_LENGTH) {
      setError("auth.validation.sixDigits");
      return;
    }
    setLoading(true);
    try {
      await authApi.verifyOtp({ phone, otp, challengeId });
      if (!task.isCurrent()) return;
      setVerified(true);
    } catch (err) {
      if (!task.isCurrent()) return;

      setError(err);
    } finally {
      if (task.isCurrent()) setLoading(false);
    }
  };

  const resend = async () => {
    if (!/^(0\d{9}|\+[1-9]\d{7,14})$/.test(phone) || cooldown > 0 || loading || resending) return;
    const task = startDeferred();
    setResending(true);
    setError(null);
    setSuccess(null);
    try {
      const result = await authApi.resendOtp(phone);
      if (!task.isCurrent()) return;
      if (!result.challengeId) throw new Error(t("auth.validation.missingChallenge"));
      setChallengeId(result.challengeId);
      setDigits(Array(OTP_LENGTH).fill(""));
      inputsRef.current[0]?.focus();
      const url = new URL(window.location.href);
      url.searchParams.set("challengeId", result.challengeId);
      window.history.replaceState(window.history.state, "", url.pathname + url.search);
      setCooldown(60);
      setSuccess("auth.otp.resent");
    } catch (err) {
      if (!task.isCurrent()) return;
      setError(err);
    } finally {
      if (task.isCurrent()) setResending(false);
    }
  };

  return (
    <AuthShell
      title={t("auth.otp.title")}
      subtitle={t("auth.otp.description", { count: OTP_LENGTH, phone: phone || t("auth.fields.yourPhone") })}
    >
      {verified ? (
        <>
          <div className="rounded-2xl border border-[#E8D6BC] bg-[#FFF5E8] p-6 text-center" role="status">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-[#F4DFB7] text-[#8F1216]">
              <Gift size={25} aria-hidden="true" />
            </div>
            <h2 className="mb-2 text-lg font-bold text-[#241510]">{t("auth.otp.linkPointsTitle")}</h2>
            <p className="text-sm leading-6 text-[#625247]">{t("auth.otp.linkPointsDescription")}</p>
          </div>
          <GuestPointsClaimPanel />
          <button type="button" className="btn-primary btn-block" onClick={() => router.push("/account?link=email")}>
            {t("auth.otp.linkPointsAction")}
          </button>
          <button type="button" className="mt-3 w-full py-2 text-sm font-semibold text-[#625247] underline" onClick={() => router.push("/account")}>
            {t("auth.otp.linkPointsLater")}
          </button>
        </>
      ) : <form className="auth-form" onSubmit={onSubmit} noValidate>
        {Boolean(error) && (
          <div className="form-error" role="alert">
            {typeof error === "string" && t.has(error) ? t(error) : errorMessage(error)}
          </div>
        )}
        {success && (
          <div className="form-success" role="status">
            {t(success)}
          </div>
        )}
        {!phone && <p className="form-error" role="alert">{t("auth.validation.registrationChallengeRequired")} <Link href="/register">{t("auth.register.action")}</Link></p>}
        {phone && !challengeId && <p className="form-error" role="status">{t("auth.otp.requestNewCode")}</p>}
        <div className="otp-input" role="group" aria-label={t("auth.otp.label")}>
          {digits.map((d, i) => (
            <input
              key={i}
              ref={(el) => {
                inputsRef.current[i] = el;
              }}
              inputMode="numeric"
              maxLength={1}
              onPaste={(event) => {
                const code = event.clipboardData
                  .getData("text")
                  .replace(/\D/g, "")
                  .slice(0, OTP_LENGTH);
                if (!code) return;
                event.preventDefault();
                setDigits(
                  Array.from(
                    { length: OTP_LENGTH },
                    (_, index) => code[index] ?? "",
                  ),
                );
                inputsRef.current[
                  Math.min(code.length, OTP_LENGTH - 1)
                ]?.focus();
              }}
              autoComplete={i === 0 ? "one-time-code" : "off"}
              value={d}
              onChange={(e) => setDigit(i, e.target.value)}
              onKeyDown={(e) => onKeyDown(i, e)}
              aria-label={t("business.verifyotp.digit", { value1: i + 1 })}
            />
          ))}
        </div>
        <button
          type="submit"
          className="btn-primary btn-block"
          disabled={loading || !challengeId || !phone}
        >
          {loading ? t("auth.otp.verifying") : t("common.confirm")}
        </button>
        <div className="rounded-2xl border border-[#E8D6BC] bg-[#FFF5E8] p-4 text-center">
          <p className="mb-3 text-sm font-semibold text-[#625247]">{t("auth.otp.notReceived")}</p>
          <button
            type="button"
            onClick={resend}
            disabled={resending || loading || cooldown > 0 || !/^0\d{9,10}$/.test(phone)}
            className="w-full rounded-xl border border-[#8F1216] bg-white px-4 py-3 text-sm font-bold text-[#8F1216] transition-colors hover:bg-[#F9E5E1] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {cooldown > 0
              ? t("auth.otp.resendCountdown", { seconds: cooldown })
              : resending
                ? t("auth.otp.sending")
                : t("auth.otp.resend")}
          </button>
        </div>
        <span className="auth-footer-link">
          <Link href="/login">{t("auth.backToLogin")}</Link>
        </span>
      </form>}
    </AuthShell>
  );
}

export default function VerifyOtpPage() {
  const t = useTranslations();
  return (
    <React.Suspense
      fallback={
        <AuthShell title={t("auth.otp.title")}>
          <div />
        </AuthShell>
      }
    >
      <VerifyOtpForm />
    </React.Suspense>
  );
}
