// v15: one heavy engine at a time (js/lib/engines.js)
import { register, claim, engineState } from '../js/lib/engines.js';

export default function ({ test, eq }) {
  test('v15 engines: a starting engine frees the idle ones, never a busy one or itself', async () => {
    const stopped = [];
    let busyB = false;
    register('t-a', () => stopped.push('a'), () => false);
    register('t-b', () => stopped.push('b'), () => busyB);
    register('t-c', () => { throw new Error('stop failed'); }, () => false); // a failing stop does not break claim
    register('t-d', () => stopped.push('d'), () => { throw new Error('unknown'); }); // unknown state: left alone
    busyB = true;
    claim('t-a');
    await new Promise(r => setTimeout(r, 0));
    eq(stopped, []);
    busyB = false;
    claim('t-a');
    await new Promise(r => setTimeout(r, 0));
    eq(stopped, ['b']);
    claim('t-b');
    await new Promise(r => setTimeout(r, 0));
    eq(stopped, ['b', 'a']);
    eq(engineState().filter(e => e.name.startsWith('t-a')).length, 1);
  });
}
