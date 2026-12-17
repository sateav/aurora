import { useState } from "react";
import { useAuthContext } from "@asgardeo/auth-react";
import { LanguagePicker, useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import { Mark } from "../components/ui";

export function Landing() {
  const { t } = useI18n();
  const s = useSession();
  const auth = useAuthContext();
  const [going, setGoing] = useState(false);
  const busy = going || Boolean(auth.state?.isLoading);

  return (
    <div className="landing">
      <main className="landing__center">
        <div className="landing__brand">
          <Mark size={36} />
          <span>{t("brand.name")}</span>
        </div>
        <section className="landing__card">
          <h1 className="landing__title">{t("landing.heading")}</h1>
          <p className="landing__sub">{t("brand.console")}</p>
          <button
            className="btn btn--primary btn--lg btn--block"
            disabled={busy}
            onClick={() => {
              setGoing(true);
              void s.signIn("/home");
            }}
          >
            {busy ? t("landing.redirecting") : t("landing.signIn")}
          </button>
        </section>
        <footer className="landing__foot">
          <span>{t("landing.fineprint")}</span>
          <LanguagePicker />
        </footer>
      </main>
    </div>
  );
}
