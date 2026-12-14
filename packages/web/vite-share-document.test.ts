import { describe, expect, test } from 'vitest';
import { createShimLookup } from './vite-share-document';

describe('share document shims', () => {
  test('match a POSIX path resolved under a Windows source root', () => {
    const lookup = createShimLookup('D:\\a\\hao-work\\hao-work\\packages\\ui\\src');
    expect(lookup('D:/a/hao-work/hao-work/packages/ui/src/lib/i18n/index.ts'))
      .toBe('D:/a/hao-work/hao-work/packages/ui/src/share-document/shims/i18n.ts');
  });

  test('match a POSIX path resolved under a POSIX source root', () => {
    const lookup = createShimLookup('/work/packages/ui/src');
    expect(lookup('/work/packages/ui/src/components/chat/MarkdownRenderer.tsx?used'))
      .toBe('/work/packages/ui/src/share-document/shims/markdown.tsx');
  });

  test('leave modules without a shim alone', () => {
    const lookup = createShimLookup('/work/packages/ui/src');
    expect(lookup('/work/packages/ui/src/components/chat/markdown/streamdownCodeWorker.ts')).toBeNull();
  });
});
