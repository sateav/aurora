import React, { useEffect, useRef } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { AuthProvider, useAuthContext } from "@asgardeo/auth-react";

import "@fontsource/spectral/400.css";
import "@fontsource/spectral/600.css";
import "@fontsource-variable/figtree";
import "./styles.css";

import { config, missingConfig } from "./config";
import { I18nProvider, useI18n } from "./lib/i18n";
import { SessionProvider, takeReturnTo, takeSignInParams, useSession } from "./lib/session";
import { LedgerProvider } from "./lib/ledger";
import { Shell } from "./components/Shell";
import { Mark, Notice } from "./components/ui";
import { Landing } from "./pages/Landing";
import { Home } from "./pages/Home";
import { Customers } from "./pages/Customers";
import { Financing } from "./pages/Financing";
import { Agents } from "./pages/Agents";
import { Risk } from "./pages/Risk";
import { Room } from "./pages/Room";
import { Token } from "./pages/Token";

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="centered">
      <Mark size={40} />
      {children}
    </div>
  );
}

// IS sends the person back here with a code; the SDK exchanges it, then we go where they were headed.
function Callback() {
  const { t } = useI18n();
  const auth = useAuthContext();
  const s = useSession();
  const navigate = useNavigate();
  useEffect(() => {
    if (s.ready) navigate(takeReturnTo(), { replace: true });
  }, [s.ready, navigate]);
  const error = new URLSearchParams(window.location.search).get("error_description");
  if (error) {
    return (
      <Centered>
        <Notice tone="danger">{t("error.signIn", { message: error })}</Notice>
        <a className="btn btn--primary" href="/">{t("notFound.back")}</a>
      </Centered>
    );
  }
  if (!auth.state?.isLoading && !auth.state?.isAuthenticated && !new URLSearchParams(window.location.search).get("code")) {
    return <Navigate to="/" replace />;
  }
  return (
    <Centered>
      <p className="muted">{t("callback.working")}</p>
    </Centered>
  );
}

// Step-up and switch-user land here after ending the local session: go straight back to IS.
function SignIn() {
  const { t } = useI18n();
  const auth = useAuthContext();
  const started = useRef(false);
  useEffect(() => {
    if (started.current || auth.state?.isLoading) return;
    started.current = true;
    void auth.signIn(takeSignInParams());
  }, [auth]);
  return (
    <Centered>
      <p className="muted">{t("stepup.redirecting")}</p>
    </Centered>
  );
}

function NotFound() {
  const { t } = useI18n();
  return (
    <div className="page">
      <h1 className="page__title">{t("notFound.title")}</h1>
      <a className="btn btn--primary" href="/home">{t("notFound.back")}</a>
    </div>
  );
}

function App() {
  const auth = useAuthContext();
  const s = useSession();
  const signedIn = Boolean(auth.state?.isAuthenticated);

  return (
    <Routes>
      <Route path="/callback" element={<Callback />} />
      <Route path="/signin" element={<SignIn />} />
      <Route path="/" element={signedIn ? <Navigate to="/home" replace /> : <Landing />} />
      <Route
        path="*"
        element={
          !signedIn ? (
            auth.state?.isLoading ? <Centered><span /></Centered> : <Navigate to="/" replace />
          ) : !s.ready ? (
            <Centered><span /></Centered>
          ) : (
            <LedgerProvider>
              <Shell>
                <Routes>
                  <Route path="/home" element={<Home />} />
                  <Route path="/customers" element={<Customers />} />
                  <Route path="/financing" element={<Financing />} />
                  <Route path="/agents" element={<Agents />} />
                  <Route path="/risk" element={<Risk />} />
                  <Route path="/room" element={<Room />} />
                  <Route path="/token" element={<Token />} />
                  <Route path="*" element={<NotFound />} />
                </Routes>
              </Shell>
            </LedgerProvider>
          )
        }
      />
    </Routes>
  );
}

function Setup({ missing }: { missing: string[] }) {
  const { t } = useI18n();
  return (
    <Centered>
      <h1 className="page__title">{t("setup.title")}</h1>
      <p>{t("setup.body")}</p>
      <pre className="code">{missing.map((k) => `${k}=`).join("\n")}</pre>
    </Centered>
  );
}

const missing = missingConfig();
const root = ReactDOM.createRoot(document.getElementById("root")!);

root.render(
  <React.StrictMode>
    <I18nProvider>
      {missing.length ? (
        <Setup missing={missing} />
      ) : (
        <AuthProvider
          config={{
            baseUrl: config.isBaseUrl,
            clientID: config.isClientId,
            signInRedirectURL: config.signInRedirectUrl,
            signOutRedirectURL: config.signOutRedirectUrl,
            scope: config.scopes,
            storage: "sessionStorage" as never,
          }}
        >
          <SessionProvider>
            <BrowserRouter>
              <App />
            </BrowserRouter>
          </SessionProvider>
        </AuthProvider>
      )}
    </I18nProvider>
  </React.StrictMode>
);
