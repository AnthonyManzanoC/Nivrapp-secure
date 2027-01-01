import { ComponentFixture, TestBed } from '@angular/core/testing';
import { TranslateService } from '../../core/services/translate.service';
import { AccountNavigationComponent } from './account-navigation.component';

describe('Account section navigation', () => {
  let fixture: ComponentFixture<AccountNavigationComponent>;
  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [AccountNavigationComponent], providers: [
      { provide: TranslateService, useValue: { instant: (_key: string, fallback: string) => fallback } },
    ] });
    fixture = TestBed.createComponent(AccountNavigationComponent);
    fixture.detectChanges();
  });

  it('labels the navigation and opens the exact section chosen through a real button', () => {
    const chosen = jasmine.createSpy('openSection');
    fixture.componentInstance.openSection.subscribe(chosen);
    const nav = fixture.nativeElement.querySelector('nav') as HTMLElement;
    expect(nav.getAttribute('aria-label')).toBe('Secciones de cuenta');
    const buttons = Array.from(nav.querySelectorAll('button'));
    expect(buttons.map(button => button.getAttribute('aria-controls'))).toEqual([
      'account-privacy', 'account-lock', 'account-identity', 'account-devices', 'account-link',
      'account-chats', 'account-notifications', 'account-appearance', 'account-storage',
      'account-language', 'account-behavior', 'account-plan', 'account-share', 'account-help', 'account-danger',
    ]);
    for (const button of buttons) {
      expect(button.querySelector('.setting-icon')).not.toBeNull();
      expect(button.querySelector('strong')?.textContent?.trim()).toBeTruthy();
      expect(button.querySelector('small')?.textContent?.trim()).toBeTruthy();
      expect(button.querySelector('.arrow')).not.toBeNull();
      expect(button.getAttribute('data-section')).toBe(button.getAttribute('aria-controls'));
      button.click();
      expect(chosen.calls.mostRecent().args).toEqual([button.dataset['section']]);
    }
    expect(chosen).toHaveBeenCalledTimes(buttons.length);
  });

  it('keeps settings in one full-width column on phones and desktop without horizontal overflow', async () => {
    const host = fixture.nativeElement as HTMLElement;
    const nav = host.querySelector('nav')!;
    for (const width of [288, 320, 390, 720]) {
      host.style.width = `${width}px`;
      host.style.maxWidth = `${width}px`;
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(nav.scrollWidth).withContext(`${width}px overflow`).toBeLessThanOrEqual(nav.clientWidth + 1);
      for (const button of Array.from(nav.querySelectorAll('button'))) {
        const bounds = button.getBoundingClientRect();
        expect(bounds.width).withContext(`${width}px target width`).toBeGreaterThanOrEqual(nav.clientWidth - 2);
        expect(bounds.height).withContext(`${width}px target height`).toBeGreaterThanOrEqual(44);
        expect(button.scrollWidth).withContext(`${width}px clipped label`).toBeLessThanOrEqual(button.clientWidth + 1);
      }
    }
  });

  it('finds settings by accent-insensitive terms and opens the first result with Enter', () => {
    const chosen = jasmine.createSpy('openSection'); fixture.componentInstance.openSection.subscribe(chosen);
    const input: HTMLInputElement = fixture.nativeElement.querySelector('input');
    input.value = '  TRADUCCIÓN '; input.dispatchEvent(new Event('input')); fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.search-result').length).toBe(1);
    expect(fixture.nativeElement.querySelector('.search-result').getAttribute('aria-controls')).toBe('account-language');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(chosen).toHaveBeenCalledOnceWith('account-language');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); fixture.detectChanges();
    expect(input.value).toBe(''); expect(fixture.nativeElement.querySelectorAll('nav button').length).toBe(15);
  });

  it('supports actual translated labels, multiple words, clearing and empty search feedback', () => {
    const translator = TestBed.inject(TranslateService);
    spyOn(translator, 'instant').and.callFake((key, fallback) => key === 'ACCOUNT.NOTIFICATIONS' ? 'Benachrichtigungen' : fallback || key);
    fixture.componentInstance.query.set('Benachrichtigungen'); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.search-result').getAttribute('aria-controls')).toBe('account-notifications');
    fixture.componentInstance.query.set('foto avatar'); fixture.detectChanges();
    expect(fixture.componentInstance.results().map(section => section.id)).toEqual(['account-profile']);
    fixture.componentInstance.query.set('no existe este ajuste'); fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role="status"]').textContent).toContain('0');
    expect(fixture.nativeElement.querySelector('.search-empty')).not.toBeNull();
    fixture.nativeElement.querySelector('.clear-search').click(); fixture.detectChanges();
    expect(fixture.componentInstance.query()).toBe('');
    expect(document.activeElement).toBe(fixture.nativeElement.querySelector('input'));
  });

  it('finds a translated subtitle and retains the query when returning from a section', () => {
    const translator = TestBed.inject(TranslateService);
    spyOn(translator, 'instant').and.callFake((key, fallback) =>
      key === 'ACCOUNT.MENU_CHATS' ? 'Hintergrund, Farbe und Textgröße' : fallback || key);
    const host = fixture.nativeElement as HTMLElement;
    const input = host.querySelector('input')!;
    input.value = 'Hintergrund';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const button = host.querySelector<HTMLButtonElement>('[data-section="account-chats"]')!;
    expect(button.querySelector('small')?.textContent).toContain('Hintergrund');
    button.click();
    host.hidden = true;
    fixture.detectChanges();
    expect(getComputedStyle(host).display).toBe('none');
    host.hidden = false;
    fixture.detectChanges();
    expect(input.value).toBe('Hintergrund');
    expect(host.querySelectorAll('nav button').length).toBe(1);
    expect(host.querySelector('nav button')).toBe(button);
  });
});
