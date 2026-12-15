import { useEffect, useRef, useState } from "react";
import { Field } from "../../ui/react/primitives.js";
import { copyTextToClipboard } from "../clipboard.js";
import {
  cleanPairingCode,
  PAIRING_CODE_LENGTH,
  PairingCodeInput,
} from "./PairingCodeInput.js";

type Mode = "account" | "invite" | "pairing" | "token";

const MODE_HEAD: Readonly<
  Record<
    Mode,
    { eyebrow: string; title: string; lead: string; submit: string }
  >
> = {
  account: {
    eyebrow: "成员账号",
    title: "登录到工作区",
    lead: "使用管理员为你创建的成员账号登录。",
    submit: "登录",
  },
  invite: {
    eyebrow: "激活账号",
    title: "激活账号或重置口令",
    lead: "输入管理员签发的 8 位邀请码或重置码，并设置新的登录口令。",
    submit: "设置口令并登录",
  },
  pairing: {
    eyebrow: "设备配对",
    title: "用配对码登录",
    lead: "在项目目录运行下面的命令，把终端打印的 8 位配对码填到下面。",
    submit: "用配对码登录",
  },
  token: {
    eyebrow: "访问令牌",
    title: "用访问令牌登录",
    lead: "访问令牌仅用于脚本或排障。日常登录请使用账号口令。",
    submit: "用访问令牌连接",
  },
};

const INVITE_CODE_LENGTH = PAIRING_CODE_LENGTH;

export function AuthorizeStep({
  baseUrl,
  code,
  onCodeChange,
  busy,
  issueMessage,
  onConnect,
  onBack,
}: {
  baseUrl: string;
  code: string;
  onCodeChange: (code: string) => void;
  busy: boolean;
  issueMessage: string | null;
  onConnect: (input: {
    loginName?: string;
    password?: string;
    invitationCode?: string;
    pairingCode?: string;
    token?: string;
    rememberDevice?: boolean;
  }) => void;
  onBack: () => void;
}) {
  const tokenRef = useRef<HTMLInputElement>(null);
  const loginNameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const invitationRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<Mode>(() =>
    code.length > 0 ? "pairing" : "account",
  );
  const [rememberDevice, setRememberDevice] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (code.length > 0) {
      setMode("pairing");
    }
  }, [code]);

  const switchMode = (next: Mode): void => {
    if (busy) {
      return;
    }
    setMode(next);
    setError(null);
  };

  const submit = (): void => {
    if (busy) {
      return;
    }
    if (mode === "account") {
      const passwordInput = passwordRef.current;
      const password = passwordInput?.value ?? "";
      if (passwordInput !== null) {
        passwordInput.value = "";
      }
      const loginName = loginNameRef.current?.value.trim() ?? "";
      if (loginName.length === 0 || password.length === 0) {
        setError("请输入登录名和口令。");
        return;
      }
      setError(null);
      onConnect({ loginName, password, rememberDevice });
      return;
    }
    if (mode === "invite") {
      const invitationInput = invitationRef.current;
      const invitationCode = cleanPairingCode(invitationInput?.value ?? "");
      if (invitationInput !== null) {
        invitationInput.value = "";
      }
      const passwordInput = passwordRef.current;
      const password = passwordInput?.value ?? "";
      if (passwordInput !== null) {
        passwordInput.value = "";
      }
      if (invitationCode.length !== INVITE_CODE_LENGTH) {
        setError("请输入完整的 8 位邀请码或重置码。");
        return;
      }
      if (password.length === 0) {
        setError("请设置新的登录口令。");
        return;
      }
      setError(null);
      onConnect({ invitationCode, password, rememberDevice });
      return;
    }
    if (mode === "token") {
      const input = tokenRef.current;
      const token = input?.value.trim() ?? "";
      if (input !== null) {
        input.value = "";
      }
      if (token.length === 0) {
        setError("请输入访问令牌。");
        return;
      }
      setError(null);
      onConnect({ token, rememberDevice });
      return;
    }
    if (code.length !== 8) {
      setError("请输入完整的 8 位配对码。");
      return;
    }
    setError(null);
    onConnect({ pairingCode: code, rememberDevice });
  };

  const copyCommand = async (): Promise<void> => {
    const result = await copyTextToClipboard("pnpm console:pair");
    if (!result.ok) {
      setCopied(false);
      setError(result.message);
      return;
    }
    setError(null);
    setCopied(true);
  };

  const message = error ?? issueMessage;
  const head = MODE_HEAD[mode];

  return (
    <form
      className="cx-conn-step cx-conn-login"
      data-testid="connect-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      noValidate
    >
      <div className="cx-conn-servicebar">
        <span className="cx-conn-servicebar__label">服务工作区</span>
        <code className="cx-conn-servicebar__url">{baseUrl}</code>
        <button
          type="button"
          className="cx-conn-textbtn cx-conn-servicebar__change"
          data-testid="service-change"
          disabled={busy}
          onClick={onBack}
        >
          更换
        </button>
      </div>

      <header className="cx-conn-step__head">
        <p className="cx-conn-step__eyebrow">{head.eyebrow}</p>
        <h2 className="cx-conn-step__title">{head.title}</h2>
        <p className="cx-conn-step__lead">{head.lead}</p>
      </header>

      {mode === "pairing" ? (
        <div className="cx-conn-cmd">
          <span className="cx-conn-cmd__prompt" aria-hidden="true">
            $
          </span>
          <code className="cx-conn-cmd__text">pnpm console:pair</code>
          <button
            type="button"
            className="cx-conn-cmd__copy"
            disabled={busy}
            onClick={() => {
              void copyCommand();
            }}
          >
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      ) : null}

      {mode === "account" ? (
        <>
          <Field id="login-name" label="登录名" hint="邮箱或工号均可。">
            <input
              ref={loginNameRef}
              className="cx-input"
              id="login-name"
              name="login-name"
              type="text"
              autoComplete="username"
              spellCheck={false}
              disabled={busy}
              data-testid="login-name"
              onInput={() => {
                setError(null);
              }}
            />
          </Field>
          <Field id="login-password" label="口令">
            <input
              ref={passwordRef}
              className="cx-input"
              id="login-password"
              name="login-password"
              type="password"
              autoComplete="current-password"
              disabled={busy}
              data-testid="login-password"
              onInput={() => {
                setError(null);
              }}
            />
          </Field>
        </>
      ) : null}

      {mode === "invite" ? (
        <>
          <Field
            id="invitation-code"
            label="邀请码或重置码"
            hint="形如 XXXX-XXXX，5 分钟内有效且只能使用一次。"
          >
            <input
              ref={invitationRef}
              className="cx-input cx-mono"
              id="invitation-code"
              name="invitation-code"
              type="text"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              data-testid="invitation-code"
              onInput={() => {
                setError(null);
              }}
            />
          </Field>
          <Field id="login-password" label="新口令" hint="12–128 个字符。">
            <input
              ref={passwordRef}
              className="cx-input"
              id="login-password"
              name="login-password"
              type="password"
              autoComplete="new-password"
              disabled={busy}
              data-testid="login-password"
              onInput={() => {
                setError(null);
              }}
            />
          </Field>
        </>
      ) : null}

      {mode === "token" ? (
        <Field
          id="access-token"
          label="访问令牌"
          hint="仅保存在本标签页内存中，提交后立即从表单清除。"
        >
          <input
            ref={tokenRef}
            className="cx-input"
            id="access-token"
            name="access-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            data-testid="access-token"
            onInput={() => {
              setError(null);
            }}
          />
        </Field>
      ) : null}

      {mode === "pairing" ? (
        <div className="cx-conn-codeblock">
          <PairingCodeInput value={code} onChange={onCodeChange} disabled={busy} />
          <p className="cx-conn-code__hint">
            5 分钟内有效，仅可使用一次。粘贴整串会自动分格。
          </p>
        </div>
      ) : null}

      <label className="cx-conn-remember">
        <input
          type="checkbox"
          checked={rememberDevice}
          disabled={busy}
          data-testid="remember-device"
          onChange={(event) => {
            setRememberDevice(event.currentTarget.checked);
          }}
        />
        <span>记住这台设备（30 天内免重复登录）</span>
      </label>

      {message === null ? null : (
        <div className="cx-conn-alert" role="alert">
          <span className="cx-conn-alert__dot" aria-hidden="true" />
          <span>{message}</span>
        </div>
      )}

      <button
        type="submit"
        id="pairing-submit"
        className="cx-btn cx-btn--primary cx-connect__primary"
        data-testid="connect-submit"
        disabled={busy}
      >
        {busy ? "正在验证…" : head.submit}
      </button>

      {mode === "account" ? (
        <div className="cx-conn-auth-alt">
          <button
            type="button"
            className="cx-conn-textbtn"
            data-testid="invite-code-toggle"
            disabled={busy}
            onClick={() => {
              switchMode("invite");
            }}
          >
            首次使用或忘记口令？用邀请码
          </button>
        </div>
      ) : (
        <div className="cx-conn-auth-alt">
          <button
            type="button"
            className="cx-conn-textbtn"
            data-testid="account-mode-toggle"
            disabled={busy}
            onClick={() => {
              switchMode("account");
            }}
          >
            返回账号登录
          </button>
        </div>
      )}

      {mode === "account" || mode === "invite" ? (
        <div className="cx-conn-other" data-testid="other-methods">
          <button
            type="button"
            className="cx-conn-other__toggle"
            data-testid="other-methods-toggle"
            aria-expanded={otherOpen}
            disabled={busy}
            onClick={() => {
              setOtherOpen((open) => !open);
            }}
          >
            <span>其他登录方式</span>
            <span aria-hidden="true">{otherOpen ? "收起" : "展开"}</span>
          </button>
          {otherOpen ? (
            <div className="cx-conn-other__body">
              <button
                type="button"
                className="cx-conn-other__option"
                data-testid="pairing-mode-toggle"
                disabled={busy}
                onClick={() => {
                  switchMode("pairing");
                }}
              >
                <span className="cx-conn-other__name">设备配对码</span>
                <span className="cx-conn-other__hint">
                  本机快速授权 · 5 分钟一次性
                </span>
              </button>
              <button
                type="button"
                className="cx-conn-other__option"
                data-testid="token-fallback-toggle"
                disabled={busy}
                onClick={() => {
                  switchMode("token");
                }}
              >
                <span className="cx-conn-other__name">访问令牌</span>
                <span className="cx-conn-other__hint">
                  仅用于脚本或排障，日常不要使用
                </span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <p className="cx-conn-step__note">
        登录后会获得 12 小时会话；勾选记住设备为 30 天。口令、邀请码、配对码和令牌不会写入浏览器存储、地址栏或页面文本。
      </p>
    </form>
  );
}
