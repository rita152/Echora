// Inline source preserves the reference picker's monochrome currentColor rendering.
import css from './public/reference/icons/mention-file-css.svg?raw';
import html from './public/reference/icons/mention-file-html.svg?raw';
import image from './public/reference/icons/mention-file-image.svg?raw';
import json from './public/reference/icons/mention-file-json.svg?raw';
import markdown from './public/reference/icons/mention-file-markdown.svg?raw';
import react from './public/reference/icons/mention-file-react.svg?raw';
import text from './public/reference/icons/mention-file-text.svg?raw';
import typescript from './public/reference/icons/mention-file-typescript.svg?raw';
import folder from './public/reference/icons/mention-folder.svg?raw';

const mentionIcons: Record<string, string> = {
  'mention-file-css': css,
  'mention-file-html': html,
  'mention-file-image': image,
  'mention-file-json': json,
  'mention-file-markdown': markdown,
  'mention-file-react': react,
  'mention-file-text': text,
  'mention-file-typescript': typescript,
  'mention-folder': folder,
};

export function mentionIconSvg(name: string): string | null {
  return mentionIcons[name] ?? null;
}
