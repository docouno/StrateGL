import metadata from '../package.json' with { type: 'json' };

export const version: string = metadata.version;

export type * from './layout.js';
