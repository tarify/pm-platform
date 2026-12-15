import { useRef } from "react";

const CODE_LENGTH = 8;
const INVALID = /[^ABCDEFGHJKMNPQRSTUVWXYZ23456789]/gu;

/** Normalizes user input to the 31-character pairing alphabet (no 0/O/1/I/L). */
export function cleanPairingCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[\s_-]/gu, "")
    .replace(INVALID, "")
    .slice(0, CODE_LENGTH);
}

export function PairingCodeInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const normalized = cleanPairingCode(value);
  const chars = Array.from(
    { length: CODE_LENGTH },
    (_, index) => normalized[index] ?? "",
  );

  const focusAt = (index: number): void => {
    const target = refs.current[Math.max(0, Math.min(CODE_LENGTH - 1, index))];
    target?.focus();
    target?.select();
  };

  const fillFrom = (start: number, cleaned: string): void => {
    if (cleaned.length === 0) {
      return;
    }
    const next = [...chars];
    for (let offset = 0; offset < cleaned.length; offset += 1) {
      const index = start + offset;
      if (index >= CODE_LENGTH) {
        break;
      }
      next[index] = cleaned[offset] ?? "";
    }
    onChange(next.join(""));
    focusAt(start + cleaned.length);
  };

  return (
    <div className="cx-conn-code" data-testid="pairing-code" role="group" aria-label="8 位配对码">
      {Array.from({ length: CODE_LENGTH }, (_, index) => (
        <div key={index} className="cx-conn-code__slot">
          {index === 4 ? <span className="cx-conn-code__dash" aria-hidden="true" /> : null}
          <input
            ref={(element) => {
              refs.current[index] = element;
            }}
            className="cx-conn-code__cell"
            value={chars[index] ?? ""}
            aria-label={`配对码第 ${String(index + 1)} 位`}
            autoComplete={index === 0 ? "one-time-code" : "off"}
            spellCheck={false}
            inputMode="text"
            maxLength={1}
            disabled={disabled}
            onChange={(event) => {
              const cleaned = cleanPairingCode(event.currentTarget.value);
              const next = [...chars];
              next[index] = cleaned.slice(-1);
              onChange(next.join(""));
              if (cleaned.length > 0) {
                focusAt(index + 1);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Backspace" && (chars[index] ?? "") === "") {
                event.preventDefault();
                focusAt(index - 1);
              } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                focusAt(index - 1);
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                focusAt(index + 1);
              }
            }}
            onPaste={(event) => {
              const text = event.clipboardData.getData("text");
              if (text.length === 0) {
                return;
              }
              event.preventDefault();
              const cleaned = cleanPairingCode(text);
              if (cleaned.length === CODE_LENGTH) {
                fillFrom(0, cleaned);
              } else {
                fillFrom(index, cleaned);
              }
            }}
          />
        </div>
      ))}
    </div>
  );
}

export { CODE_LENGTH as PAIRING_CODE_LENGTH };
