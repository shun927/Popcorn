import { useEffect, useRef } from 'react';

type TurnstileRenderOptions = {
  sitekey: string;
  action?: string;
  theme?: 'light' | 'dark' | 'auto';
  callback?: (token: string) => void;
  'expired-callback'?: () => void;
  'timeout-callback'?: () => void;
  'error-callback'?: () => void;
};

type TurnstileApi = {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let scriptPromise: Promise<TurnstileApi> | undefined;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT}"]`);
    if (existing) {
      existing.addEventListener('load', () => {
        if (window.turnstile) resolve(window.turnstile);
        else reject(new Error('Turnstile API unavailable'));
      }, { once: true });
      existing.addEventListener('error', () => {
        existing.remove();
        scriptPromise = undefined;
        reject(new Error('Turnstile script failed to load'));
      }, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (window.turnstile) resolve(window.turnstile);
      else {
        script.remove();
        scriptPromise = undefined;
        reject(new Error('Turnstile API unavailable'));
      }
    };
    script.onerror = () => {
      script.remove();
      scriptPromise = undefined;
      reject(new Error('Turnstile script failed to load'));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export function TurnstileWidget({ siteKey, action, resetKey, onToken, onLoadError }: {
  siteKey: string;
  action: string;
  resetKey: number;
  onToken: (token: string) => void;
  onLoadError: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | undefined>(undefined);
  const callbacks = useRef({ onToken, onLoadError });
  useEffect(() => { callbacks.current = { onToken, onLoadError }; }, [onToken, onLoadError]);

  useEffect(() => {
    let active = true;
    void loadTurnstile().then(api => {
      if (!active || !container.current) return;
      widgetId.current = api.render(container.current, {
        sitekey: siteKey,
        action,
        theme: 'light',
        callback: token => callbacks.current.onToken(token),
        'expired-callback': () => callbacks.current.onToken(''),
        'timeout-callback': () => callbacks.current.onToken(''),
        'error-callback': () => {
          callbacks.current.onToken('');
          callbacks.current.onLoadError();
        },
      });
    }).catch(() => {
      if (active) callbacks.current.onLoadError();
    });
    return () => {
      active = false;
      if (widgetId.current && window.turnstile) {
        window.turnstile.remove(widgetId.current);
        widgetId.current = undefined;
      }
    };
  }, [siteKey, action]);

  useEffect(() => {
    if (resetKey === 0) return;
    if (widgetId.current && window.turnstile) {
      window.turnstile.reset(widgetId.current);
    }
  }, [resetKey]);

  return <div className="turnstile-box" ref={container} />;
}
