// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { describe, expect, it, vi } from 'vitest';
import ScrollControls from './ScrollControls.vue';

function makeScroller() {
  const main = document.createElement('main');
  main.className = 'smax-main';
  const scroller = document.createElement('div');
  scroller.style.overflowY = 'auto';
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, value: 300 },
    scrollHeight: { configurable: true, value: 1000 },
  });
  main.append(scroller);
  document.body.append(main);
  return { main, scroller };
}

describe('ScrollControls', () => {
  it('scrolls the active app container to the top and bottom', async () => {
    const { main, scroller } = makeScroller();
    const scrollTo = vi.fn();
    scroller.scrollTo = scrollTo;
    const wrapper = mount(ScrollControls);
    await nextTick();

    const [topButton, bottomButton] = wrapper.findAll('button');
    expect(topButton.attributes('aria-label')).toBe('Cuộn lên đầu trang');
    expect(bottomButton.attributes('aria-label')).toBe('Cuộn xuống cuối trang');
    expect(topButton.attributes('disabled')).toBeDefined();
    expect(bottomButton.attributes('disabled')).toBeUndefined();

    await bottomButton.trigger('click');
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'smooth' });

    Object.defineProperty(scroller, 'scrollTop', { configurable: true, value: 700, writable: true });
    scroller.dispatchEvent(new Event('scroll'));
    await nextTick();
    expect(topButton.attributes('disabled')).toBeUndefined();

    await topButton.trigger('click');
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });

    wrapper.unmount();
    main.remove();
  });
});
