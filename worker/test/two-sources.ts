// Two scripted sources, for tests that need a board with more than one: the usual fake and a second
// with its own id. Each records its own calls and plays back its own slates (see fake-adapter.ts).

import type { Adapter } from '../src/model.ts';
import { makeFake } from './fake-adapter.ts';

export const first = makeFake();
export const second = makeFake();
export const adapters: Record<string, Adapter> = { fake: first.adapter, second: { ...second.adapter, id: 'second' } };
