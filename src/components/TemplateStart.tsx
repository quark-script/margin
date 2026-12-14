import { useCallback, useMemo, useRef, useState } from "react";
import { ChevronDown, FileText } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { BlockNoteEditor } from "@blocknote/core";
import { usePages } from "../store/pages";
import { applyTemplate, fromPage, STARTERS, templatesOf, type TemplateSource } from "../lib/templates";
import { displayTitle } from "../lib/text";
import { MenuItem, Popover } from "./Menu";

const SHOWN = 3;

/**
 * Under a blank page: start it from one of your templates (the latest few) or a built-in one.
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
  const shown = [...mine.slice(0, SHOWN), ...STARTERS];

  return (
    <section aria-label="Start from a template" className="mt-6 sm:px-[54px]">
      <div className="mb-2 text-[13px] text-muted">Start from a template</div>
      <div className="flex flex-wrap gap-1.5">
        {shown.map((t) => (
          <button
            key={t.key}
            onClick={() => use(t)}
            className="flex h-8 max-w-[240px] items-center gap-1.5 rounded-md border border-line px-2.5 text-[13px] text-ink/80 hover:bg-hover hover:text-ink"
          >
            <span className="flex w-4 justify-center leading-none">{t.icon || <FileText size={14} className="text-faint" />}</span>
            <span className="truncate">{displayTitle(t.name)}</span>
          </button>
        ))}
        {mine.length > SHOWN && (
          <button
            ref={more}
            onClick={() => setOpen((v) => !v)}
            className="flex h-8 items-center gap-1 rounded-md px-2 text-[13px] text-muted hover:bg-hover hover:text-ink"
          >
            All templates <ChevronDown size={14} />
          </button>
        )}
      </div>
      <Popover anchor={more.current} open={open} onClose={close} width={260}>
        <div className="max-h-[320px] overflow-y-auto">
          {mine.map((t) => (
            <MenuItem key={t.key} icon={<span className="flex w-4 justify-center">{t.icon || <FileText size={15} />}</span>} onClick={() => use(t)}>
              {displayTitle(t.name)}
            </MenuItem>
          ))}
        </div>
      </Popover>
    </section>
  );
}
