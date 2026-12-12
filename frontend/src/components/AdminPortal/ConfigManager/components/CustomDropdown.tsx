interface DropdownOption {
  value: string;
  label: string;
  emoji?: string;
}

interface CustomDropdownProps {
  id?: string;
  'aria-label'?: string;
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  style?: React.CSSProperties;
  // Existing callers may request a portal or upward menu. Native pickers handle
  // clipping and placement, including within scrollable dialogs.
  openUpward?: boolean;
  portal?: boolean;
}

export default function CustomDropdown({
  id,
  'aria-label': ariaLabel,
  value,
  options,
  onChange,
  disabled = false,
  placeholder = 'Select...',
  style,
}: CustomDropdownProps) {
  const hasValue = options.some(option => option.value === value);

  return (
    <select
      id={id}
      className="branding-input"
      aria-label={ariaLabel || (!id ? placeholder : undefined)}
      value={hasValue ? value : ''}
      disabled={disabled}
      onChange={event => onChange(event.currentTarget.value)}
      style={{
        colorScheme: 'dark',
        width: '100%',
        minWidth: 0,
        fontSize: '1rem',
        paddingBlock: '0.6rem',
        ...style,
      }}
    >
      {!hasValue && <option value="" disabled>{placeholder}</option>}
      {options.map(({ value, label, emoji }) => (
        <option key={value} value={value}>{emoji && `${emoji} `}{label}</option>
      ))}
    </select>
  );
}
