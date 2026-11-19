import type { Element, Root, RootContent } from 'hast';
import type { Plugin } from 'unified';

export const assistantMarkdownStructure: Plugin<[], Root> = () => (tree, file) => {
  const source = String(file);

  function normalize(children: RootContent[], insideCode = false) {
    let precedingElement: Element | undefined;
    for (let index = 0; index < children.length; index += 1) {
      const element = children[index]!;
      if (element.type !== 'element') continue;

      if (element.tagName === 'ul' && precedingElement?.tagName === 'ol') {
        // The reference continues an ordered item with an immediately following unordered list.
        const lastItem = precedingElement.children.findLast((child) => child.type === 'element' && child.tagName === 'li');
        if (lastItem?.type === 'element') {
          lastItem.children.push(element);
          normalize(element.children);
          children.splice(index, 1);
          index -= 1;
          continue;
        }
      }

      if (element.tagName === 'code' && !insideCode) {
        const start = element.position?.start.offset;
        const end = element.position?.end.offset;
        // Backticks touching Han text or Chinese punctuation are literal in the reference.
        if (start && end && /[\p{Script=Han}、。，：；！？]$/u.test(source.slice(Math.max(0, start - 2), start))) {
          children[index] = { type: 'text', value: source.slice(start, end) };
          continue;
        }
      }

      if (element.tagName === 'input' && element.properties.type === 'checkbox') {
        const label = children[index + 1];
        if (label?.type === 'text') label.value = label.value.trimStart();
      }
      normalize(element.children, insideCode || element.tagName === 'pre');
      precedingElement = element;
    }
  }

  normalize(tree.children);
};
