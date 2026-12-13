import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { TranslateService } from '../services/translate.service';
import { LocalizedDatePipe } from './localized-date.pipe';

describe('LocalizedDatePipe', () => {
  it('formats dates with the selected language without changing the instant', () => {
    const language = signal('en');
    TestBed.configureTestingModule({ providers: [{ provide: TranslateService, useValue: { currentLanguage: language } }] });
    const pipe = TestBed.runInInjectionContext(() => new LocalizedDatePipe());
    const instant = new Date(2026, 9, 3, 14, 5);
    const english = pipe.transform(instant, 'medium');
    language.set('es');
    const spanish = pipe.transform(instant, 'medium');
    expect(english).not.toBe(spanish);
    expect(pipe.transform(null)).toBe('');
    expect(pipe.transform('not-a-date')).toBe('');
  });
  it('shows relative days across a month boundary and gives a full date after a week', () => {
    jasmine.clock().install();
    try {
      jasmine.clock().mockDate(new Date(2026, 10, 1, 0, 3));
      const language = signal('es');
      TestBed.configureTestingModule({ providers: [{ provide: TranslateService, useValue: { currentLanguage: language } }] });
      const pipe = TestBed.runInInjectionContext(() => new LocalizedDatePipe());
      expect(pipe.transform(new Date(2026, 10, 1, 0, 1), 'chatDay')).toBe('hoy');
      expect(pipe.transform(new Date(2026, 9, 31, 23, 59), 'chatDay')).toBe('ayer');
      expect(pipe.transform(new Date(2026, 9, 30, 9), 'chatDay')).toBe('viernes');
      const lastWeek = new Date(2026, 9, 25, 9);
      expect(pipe.transform(lastWeek, 'chatDay')).toBe(pipe.transform(lastWeek, 'mediumDate'));
      language.set('en');
      expect(pipe.transform(new Date(2026, 9, 31, 23, 59), 'chatDay')).toBe('yesterday');
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
