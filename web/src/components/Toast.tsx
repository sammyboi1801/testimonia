import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

/** A short message at the bottom of the screen ("Added to your study"), with a link to go there. */
interface Message {
  id: number;
  text: string;
  link?: { to: string; label: string };
}

const EVENT = "testimonia-toast";
let n = 0;

export function toast(text: string, link?: Message["link"]) {
  window.dispatchEvent(new CustomEvent<Message>(EVENT, { detail: { id: ++n, text, link } }));
}

export function Toaster() {
  const [m, setM] = useState<Message | null>(null);
  useEffect(() => {
    const on = (e: Event) => setM((e as CustomEvent<Message>).detail);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  useEffect(() => {
    if (!m) return;
    const t = window.setTimeout(() => setM(null), 3200);
    return () => window.clearTimeout(t);
  }, [m]);
  if (!m) return null;
  return (
    <div className="toast" role="status" key={m.id}>
      <span>{m.text}</span>
      {m.link && (
        <Link to={m.link.to} onClick={() => setM(null)}>
          {m.link.label}
        </Link>
      )}
    </div>
  );
}
