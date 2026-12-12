interface ToggleProps {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
  label: string;
}

export function Toggle({ checked, onChange, disabled = false, label }: ToggleProps) {
  return (
    <label className="settings-toggle">
      <input type="checkbox" role="switch" checked={checked} onChange={onChange} disabled={disabled} />
      {label}
    </label>
  );
}
