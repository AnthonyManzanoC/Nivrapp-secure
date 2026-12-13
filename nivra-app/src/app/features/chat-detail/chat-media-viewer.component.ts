import { Component, ElementRef, OnDestroy, computed, input, output, signal, viewChild } from '@angular/core';
import { IonIcon, IonSpinner } from '@ionic/angular/standalone';
import { addIcons } from 'ionicons';
import { arrowBackOutline, arrowRedoOutline, contractOutline, downloadOutline, expandOutline, imageOutline, returnDownBackOutline, videocamOutline } from 'ionicons/icons';
import { ChatMessageVm } from '../../core/models/nivra.models';
import { LocalizedDatePipe } from '../../core/pipes/localized-date.pipe';
import { TranslatePipe } from '../../core/pipes/translate.pipe';
import { MessagePrivacyBadgeComponent } from './message-privacy-badge.component';

@Component({
  selector: 'app-chat-media-viewer',
  standalone: true,
  imports: [IonIcon, IonSpinner, LocalizedDatePipe, MessagePrivacyBadgeComponent, TranslatePipe],
  templateUrl: './chat-media-viewer.component.html',
  styleUrl: './chat-media-viewer.component.scss',
})
export class ChatMediaViewerComponent implements OnDestroy {
  readonly message = input.required<ChatMessageVm>();
  readonly url = input.required<string>();
  readonly name = input.required<string>();
  readonly sender = input.required<string>();
  readonly image = input.required<boolean>();
  readonly caption = input('');
  readonly allowExport = input(false);
  readonly allowReply = input(false);
  readonly saving = input(false);
  readonly error = input('');

  readonly closeViewer = output<void>();
  readonly saveFile = output<void>();
  readonly reply = output<void>();
  readonly forward = output<void>();

  readonly canExport = computed(() => this.allowExport() && !this.message().deleteAfterRead);
  readonly canReply = computed(() => this.allowReply() && !this.message().deleteAfterRead);
  readonly zoom = signal(1);
  readonly mediaFailed = signal(false);

  private readonly stage = viewChild.required<ElementRef<HTMLDivElement>>('stage');
  private zoomFrame: number | null = null;
  private pinch: { distance: number; zoom: number } | null = null;

  constructor() {
    addIcons({ arrowBackOutline, arrowRedoOutline, contractOutline, downloadOutline, expandOutline, imageOutline, returnDownBackOutline, videocamOutline });
  }

  ngOnDestroy(): void {
    if (this.zoomFrame !== null) cancelAnimationFrame(this.zoomFrame);
  }

  toggleZoom(): void {
    this.setZoom(this.zoom() > 1 ? 1 : 2);
  }

  handleKey(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      this.closeViewer.emit();
      return;
    }
    if (!this.image() || !['+', '=', '-', '0'].includes(event.key)) return;
    event.preventDefault();
    this.setZoom(event.key === '0' ? 1 : this.zoom() + (event.key === '-' ? -.25 : .25));
  }

  handleWheel(event: WheelEvent): void {
    if (!this.image() || !(event.ctrlKey || event.metaKey) || event.deltaY === 0) return;
    event.preventDefault();
    this.setZoom(this.zoom() + (event.deltaY < 0 ? .2 : -.2));
  }

  beginPinch(event: TouchEvent): void {
    if (!this.image() || event.touches.length !== 2) return;
    const distance = this.touchDistance(event.touches);
    if (!distance) return;
    this.pinch = { distance, zoom: this.zoom() };
    event.preventDefault();
  }

  movePinch(event: TouchEvent): void {
    if (!this.pinch || event.touches.length !== 2) return;
    event.preventDefault();
    this.setZoom(this.pinch.zoom * this.touchDistance(event.touches) / this.pinch.distance);
  }

  endPinch(): void {
    this.pinch = null;
  }

  private touchDistance(touches: TouchList): number {
    return Math.hypot(touches[1].clientX - touches[0].clientX, touches[1].clientY - touches[0].clientY);
  }

  private setZoom(requested: number): void {
    if (!this.image() || this.mediaFailed()) return;
    const next = Math.max(1, Math.min(4, requested));
    if (next === this.zoom()) return;
    const stage = this.stage().nativeElement;
    const x = (stage.scrollLeft + stage.clientWidth / 2) / (stage.scrollWidth || 1);
    const y = (stage.scrollTop + stage.clientHeight / 2) / (stage.scrollHeight || 1);
    this.zoom.set(next);
    if (this.zoomFrame !== null) cancelAnimationFrame(this.zoomFrame);
    this.zoomFrame = requestAnimationFrame(() => {
      this.zoomFrame = null;
      stage.scrollTo(next === 1 ? 0 : stage.scrollWidth * x - stage.clientWidth / 2,
        next === 1 ? 0 : stage.scrollHeight * y - stage.clientHeight / 2);
    });
  }
}
