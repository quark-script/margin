import { BlockNoteSchema, defaultInlineContentSpecs } from "@blocknote/core";
import { pageLinkSpec } from "../components/PageLink";

export { toKnownContent } from "./blockSchema";

/** The editor's blocks and inline content, as drawn on screen (see blockSchema.ts for converting). */
export const schema = BlockNoteSchema.create({
  inlineContentSpecs: { ...defaultInlineContentSpecs, pageLink: pageLinkSpec },
});
