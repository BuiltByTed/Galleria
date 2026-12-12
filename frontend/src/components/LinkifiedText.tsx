/** Keep punctuation outside links and let the browser validate the URL first. */
interface LinkifiedTextProps {
  text: string;
  className?: string;
}

export default function LinkifiedText({ text, className }: LinkifiedTextProps) {
  const parts = text.split(/(\b(?:https?:\/\/|www\.)[^\s<>"']+)/gi);
  return (
    <span className={className}>
      {parts.map((part, index) => {
        if (index % 2 === 0) return part;
        let label = part.replace(/[.,!?:;]+$/, '');
        if (label.endsWith(')') && !label.includes('(')) label = label.slice(0, -1);
        const href = /^www\./i.test(label) ? `https://${label}` : label;
        try {
          const url = new URL(href);
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return part;
        } catch {
          return part;
        }
        return (
          <span key={index}>
            <a href={href} target="_blank" rel="noopener noreferrer"
              style={{ color: 'inherit', textDecoration: 'underline', overflowWrap: 'anywhere' }}>
              {label}
            </a>
            {part.slice(label.length)}
          </span>
        );
      })}
    </span>
  );
}
