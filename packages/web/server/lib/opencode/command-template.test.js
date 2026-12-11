import { describe, expect, test } from 'bun:test';

import { expandCommandTemplate } from './command-template.js';

describe('expandCommandTemplate', () => {
  test('puts the whole argument text where the template asks for it', () => {
    expect(expandCommandTemplate('Review $ARGUMENTS now', 'src/app.js --strict')).toBe('Review src/app.js --strict now');
    expect(expandCommandTemplate('$ARGUMENTS and $ARGUMENTS', 'one')).toBe('one and one');
    // The arguments keep the spacing the user typed; they are not re-tokenized.
    expect(expandCommandTemplate('Run: $ARGUMENTS', '  a   b  ')).toBe('Run:   a   b  ');
    expect(expandCommandTemplate('Run: $ARGUMENTS', '')).toBe('Run: ');
  });

  test('fills positional arguments and gives the last one the rest', () => {
    expect(expandCommandTemplate('Compare $1 with $2', 'left "right side"')).toBe('Compare left with right side');
    expect(expandCommandTemplate("Use $1 or $2", "'first one' second")).toBe('Use first one or second');
    expect(expandCommandTemplate('Files: $1, $2', 'a b c')).toBe('Files: a, b c');
    // A position nothing was typed for is empty.
    expect(expandCommandTemplate('$1 $2', 'only')).toBe('only ');
    expect(expandCommandTemplate('Nothing: $1', '')).toBe('Nothing: ');
  });

  test('appends arguments to a template without a placeholder', () => {
    expect(expandCommandTemplate('Do the thing', 'extra')).toBe('Do the thing\n\nextra');
    expect(expandCommandTemplate('Do the thing', '')).toBe('Do the thing');
    expect(expandCommandTemplate('Do the thing', undefined)).toBe('Do the thing');
  });

  test('has nothing to expand for an empty template', () => {
    expect(expandCommandTemplate('', 'args')).toBeNull();
    expect(expandCommandTemplate('   \n ', 'args')).toBeNull();
    expect(expandCommandTemplate(undefined, 'args')).toBeNull();
    expect(expandCommandTemplate(null, 'args')).toBeNull();
  });
});
