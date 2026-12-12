import { useState } from "react";
import { useTranslation } from 'react-i18next';
import "./PasswordInput.css";
import { EyeIcon, CopyIcon } from "../icons/";

interface PasswordInputProps {
  id?: string;
  autoComplete?: string;
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  className?: string;
  placeholder?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  required?: boolean;
  disabled?: boolean;
}

export const PasswordInput: React.FC<PasswordInputProps> = ({
  id,
  autoComplete = "off",
  value,
  onChange,
  className = "branding-input",
  placeholder = "",
  inputRef,
  required = false,
  disabled = false,
}) => {
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(false);
  const [copyResult, setCopyResult] = useState("");
  const visibilityLabel = isVisible
    ? t('login.hidePassword', 'Hide password')
    : t('login.showPassword', 'Show password');

  const copyToClipboard = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyResult(t('userManagement.copiedToClipboard'));
    } catch {
      setCopyResult(t('login.copyFailed', 'Copy failed. Select the text and copy it manually.'));
    }
  };

  return (
    <>
      <div className="password-input-wrapper">
        <input
          id={id}
          ref={inputRef}
          type={isVisible ? "text" : "password"}
          autoComplete={autoComplete}
          spellCheck={false}
          autoCapitalize="none"
          value={value}
          onFocus={event => {
            // A configured secret is sent as a mask. Replace it on the first keystroke.
            if (value === '********' && autoComplete !== 'current-password') event.currentTarget.select();
          }}
          onChange={(e) => {
            setCopyResult("");
            onChange(e);
          }}
          className={className}
          placeholder={placeholder}
          required={required}
          disabled={disabled}
        />
        <div className="password-input-buttons">
          <button
            type="button"
            className="password-toggle-btn"
            onClick={() => setIsVisible(!isVisible)}
            title={visibilityLabel}
            aria-label={visibilityLabel}
            disabled={disabled}
          >
            <EyeIcon width="18" height="18" isSlashed={isVisible} />
          </button>
          {value && autoComplete === 'off' && value !== '********' && (
            <button
              type="button"
              className="password-copy-btn"
              onClick={copyToClipboard}
              title={t('userManagement.copy')}
              aria-label={t('userManagement.copy')}
              disabled={disabled}
            >
              <CopyIcon width="16" height="16" />
            </button>
          )}
        </div>
      </div>
      {copyResult && <small role="status">{copyResult}</small>}
    </>
  );
};
