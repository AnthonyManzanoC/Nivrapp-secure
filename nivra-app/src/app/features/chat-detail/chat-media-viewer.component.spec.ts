import { TestBed } from '@angular/core/testing';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { TranslateService } from '../../core/services/translate.service';
import { ChatMediaViewerComponent } from './chat-media-viewer.component';

describe('Chat media viewer', () => {
  beforeEach(() => TestBed.configureTestingModule({
    imports: [ChatMediaViewerComponent],
    providers: [
      provideIonicAngular({ animated: false }),
      { provide: TranslateService, useValue: { currentLanguage: () => 'es', instant: (_key: string, fallback: string) => fallback } },
    ],
  }));

  function open(deleteAfterRead: boolean) {
    const fixture = TestBed.createComponent(ChatMediaViewerComponent);
    fixture.componentRef.setInput('message', {
      id: 'photo', conversationId: 'chat', mine: false, senderUserId: 'sender',
      at: '2026-12-13T10:00:00Z', payload: { type: 'file' }, deleteAfterRead,
    });
    fixture.componentRef.setInput('url', 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
    fixture.componentRef.setInput('name', 'foto.gif');
    fixture.componentRef.setInput('sender', 'Contacto');
    fixture.componentRef.setInput('image', true);
    fixture.componentRef.setInput('caption', 'Foto del paseo');
    fixture.componentRef.setInput('allowExport', true);
    fixture.componentRef.setInput('allowReply', true);
    fixture.detectChanges();
    return fixture;
  }

  it('shows the caption and zooms by keyboard without losing the photo', () => {
    const fixture = open(false);
    const host = fixture.nativeElement as HTMLElement;
    const stage = host.querySelector('.media-stage')!;
    expect(host.querySelector('.media-caption')?.textContent).toContain('Foto del paseo');
    expect(host.querySelector('.media-save')).not.toBeNull();
    stage.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
    fixture.detectChanges();
    expect(fixture.componentInstance.zoom()).toBeGreaterThan(1);
    expect(stage.querySelector('img')).not.toBeNull();
    fixture.destroy();
  });

  it('does not expose save, forward, reply or the context menu for a view-once image', () => {
    const fixture = open(true);
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.media-save, .media-forward, .media-reply')).toBeNull();
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    host.querySelector('img')!.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBeTrue();
  });
});
