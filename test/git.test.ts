import { describe, expect, it } from 'vitest';

import { describeTreeChange } from '../src/git.js';

describe('describeTreeChange', () => {
  it('counts channels and libraries by folder, only below the tree', () => {
    const paths = [
      'mirth/channels/ADT/channel.json',
      'mirth/channels/ADT/scripts/deploy.js',
      'mirth/channels/Lab/channel.json',
      'mirth/codeTemplates/Util/library.json',
      'mirth/channelvault.json',
      'other/channels/X/channel.json',
    ];
    expect(describeTreeChange(paths, 'mirth/')).toEqual({ channels: ['ADT', 'Lab'], summary: '2 channels, 1 code template library changed' });
  });

  it('names groups and server settings, and calls a baseline-only change metadata', () => {
    expect(describeTreeChange(['channelGroups/Feeds.json', 'server/configuration.json'], '').summary).toBe('channel groups, server configuration changed');
    expect(describeTreeChange(['channelvault.json'], '').summary).toBe('metadata changed');
  });
});
