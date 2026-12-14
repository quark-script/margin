import { useCallback, useMemo, useRef, useState } from "react";
import { ChevronDown, FileText } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { BlockNoteEditor } from "@blocknote/core";
import { usePages } from "../store/pages";
import { applyTemplate, fromPage, STARTERS, templatesOf, type TemplateSource } from "../lib/templates";
import { displayTitle } from "../lib/text";
import { MenuDivider, MenuItem, Popover } from "./Menu";

/** Choices listed under the page; the rest are under "All templates". */
const SHOWN = 4;

const row =
  "-mx-2 flex h-8 items-center gap-2.5 rounded-md px-2 text-[14px] hover:bg-hover hover:text-ink [@media(pointer:coarse)]:h-10";

/**
 * Under a blank page: start it from one of your templates (latest first) or a built-in one.
 * Disappears once the page has content.
 */
export function TemplateStart({ pageId, editor }: { pageId: string; editor: BlockNoteEditor<any, any, any> | null }) {
  // The store's own pages, so the selection only changes when a template does; a selector that
  // made new objects every time would re-render without end.
  const templates = usePages(useShallow((s) => templatesOf(s.pages)));
  const mine = useMemo(() => templates.map(fromPage), [templates]);
  const more = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const use = (t: TemplateSource) => {
    close();
    applyTemplate(pageId, t, editor);
    editor?.focus();
  };
  const all = [...mine, ...STARTERS];
  const item = (t: TemplateSource) => (
    <MenuItem key={t.key} icon={t.icon || <FileText size={15} />} onClick={() => use(t)}>
      {displayTitle(t.name)}
    </MenuItem>
  );

  return (
    <section aria-label="Start from a template" className="mt-8">
      <h2 className="mb-1 text-[13px] text-faint">Start from a template</h2>
      <ul>
        {all.slice(0, SHOWN).map((t) => (
          <li key={t.key}>
            <button onClick={() => use(t)} className={`${row} max-w-full text-muted`}>
              <Icon t={t} />
              <span className="truncate">{displayTitle(t.name)}</span>
            </button>
          </li>
        ))}
        {all.length > SHOWN && (
          <li>
            <button ref={more} onClick={() => setOpen((v) => !v)} aria-expanded={open} className={`${row} text-faint`}>
              <span className="w-5" />
              All templates
              <ChevronDown size={14} />
            </button>
          </li>
        )}
      </ul>
      <Popover anchor={more.current} open={open} onClose={close} width={260}>
        <div className="max-h-[320px] overflow-y-auto">
          {mine.map(item)}
          <MenuDivider />
          {STARTERS.map(item)}
        </div>
      </Popover>
    </section>
  );
}

function Icon({ t }: { t: TemplateSource }) {
  return (
    <span className="flex w-5 shrink-0 justify-center text-[15px] leading-none">
      {t.icon || <FileText size={16} className="text-faint" strokeWidth={1.75} />}
    </span>
  );
}
