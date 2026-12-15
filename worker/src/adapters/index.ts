// Every source adapter, by the first segment of a game key.

import type { Adapter } from '../model.ts';
import { mlb } from './mlb.ts';
import { nhl } from './nhl.ts';

export const adapters: Record<string, Adapter> = { [nhl.id]: nhl, [mlb.id]: mlb };
