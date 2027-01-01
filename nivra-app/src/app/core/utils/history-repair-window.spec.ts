import { fakeAsync, tick } from '@angular/core/testing';
import { historyRepairWindow } from './history-repair-window';

describe('visible conversation history repair', () => {
  it('coalesces a whole chat, allows the final merge and stops at three requests', fakeAsync(() => {
    const calls: number[] = [], start = Date.now();
    let rescue = false;
    historyRepairWindow(() => true, () => calls.push(Date.now() - start), () => rescue = true);
    tick(15000);
    expect(calls).toEqual([2000, 6000, 15000]);
    expect(rescue).toBeFalse();
    tick(120000);
    expect(rescue).toBeTrue();
    expect(calls.length).toBe(3);
  }));
  it('stops when resolved, offline, hidden, locked or switching scope', fakeAsync(() => {
    const request = jasmine.createSpy(), rescue = jasmine.createSpy();
    let current = true;
    const close = historyRepairWindow(() => true, request, rescue);
    close();
    historyRepairWindow(() => current, request, rescue);
    tick(2000); current = false; tick(60000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(rescue).not.toHaveBeenCalled();
  }));
});
