import { describe, expect, it } from 'vitest';
import { parseSimpleCommand, splitShellWords } from '../../../src/threading/simple-shell';

describe('sh -c simple commands (S4.4)', () => {
  it('splits quotes the way exec() writes a node -e script', () => {
    expect(splitShellWords('node -p 1+1')).toEqual(['node', '-p', '1+1']);
    expect(splitShellWords(`node -e "console.log('hi')"`)).toEqual(['node', '-e', "console.log('hi')"]);
    expect(splitShellWords("echo 'a b'")).toEqual(['echo', 'a b']);
  });

  it('parses the program and leaves an empty script as nothing to run', () => {
    expect(parseSimpleCommand('node -p 1+1')).toEqual({ command: 'node', args: ['-p', '1+1'] });
    expect(parseSimpleCommand('   ')).toBeNull();
  });
});
