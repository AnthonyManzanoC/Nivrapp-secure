import { TestBed } from '@angular/core/testing';
import { CallGamePanelComponent } from './call-game-panel.component';
import { CallGameKind, applyCallGameAction, createCallGame } from '../core/games/call-game-engine';

describe('CallGamePanelComponent', () => {
  function playing(kind: CallGameKind, component = new CallGamePanelComponent()) {
    const game = createCallGame(kind, 'game', 'host');
    const joined = applyCallGameAction(game, 'guest', { type: 'join', gameId: game.id, expectedRevision: 0 }).state;
    component.state = applyCallGameAction(joined, 'host', { type: 'start', gameId: game.id, expectedRevision: 1 }).state;
    component.transportReady = true;
    component.currentUserId = 'host';
    return component;
  }

  it('drops a disc from anywhere in the column, with one accessible target per column', () => {
    const fixture = TestBed.createComponent(CallGamePanelComponent);
    const panel = playing('connect-four', fixture.componentInstance);
    const sent = spyOn(panel.action, 'emit');
    panel.state!.board[0] = 'guest';
    fixture.detectChanges();
    const columns = fixture.nativeElement.querySelectorAll('.four-board button') as NodeListOf<HTMLButtonElement>;
    expect(columns.length).toBe(7);
    expect(columns[0].disabled).toBeTrue();
    expect(columns[0].ariaLabel).toContain('llena');
    panel.move(0);
    panel.move(7);
    columns[5].querySelector<HTMLElement>('.four-cell:last-child')!.click();
    expect(sent).toHaveBeenCalledOnceWith({ type: 'move', gameId: 'game', expectedRevision: 2, index: 5 });
  });

  it('counts the flipped discs and ignores illegal choices in Reversi', () => {
    const panel = playing('reversi');
    const sent = spyOn(panel.action, 'emit');
    panel.move(0);
    panel.move(14);
    expect(sent).not.toHaveBeenCalled();
    const legal = panel.state!.board.findIndex((_, i) => panel.legalMove(i));
    panel.move(legal);
    expect(sent).toHaveBeenCalledTimes(1);
    panel.state = applyCallGameAction(panel.state!, 'host', sent.calls.mostRecent().args[0]!).state;
    expect([panel.discCount('host'), panel.discCount('guest')]).toEqual([4, 1]);
    expect(panel.myTurn()).toBeFalse();
  });

  it('allows retries after packet loss and immediate extra turns on a new revision', () => {
    const panel = playing('dots-boxes');
    const clock = spyOn(performance, 'now').and.returnValue(100);
    const sent = spyOn(panel.action, 'emit');
    panel.move(12);
    panel.move(3);
    panel.move(4);
    expect(sent).toHaveBeenCalledTimes(1);
    clock.and.returnValue(800);
    panel.move(3);
    panel.state!.revision++;
    panel.move(4);
    expect(sent).toHaveBeenCalledTimes(3);
  });

  it('avoids a second answer when a peer changes the revision but the question is unchanged', () => {
    const panel = playing('trivia');
    const sent = spyOn(panel.action, 'emit');
    panel.answer(-1);
    panel.answer(0);
    panel.state!.revision++;
    panel.answer(1);
    expect(sent).toHaveBeenCalledTimes(1);
    panel.state!.questionIndex++;
    panel.answer(1);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('offers ten games and enables the extended boards only with compatible peers', async () => {
    await TestBed.configureTestingModule({ imports: [CallGamePanelComponent] }).compileComponents();
    const fixture = TestBed.createComponent(CallGamePanelComponent);
    const component = fixture.componentInstance;
    const created = spyOn(component.create, 'emit');
    fixture.detectChanges();
    const choices = fixture.nativeElement.querySelectorAll('.game-choice') as NodeListOf<HTMLButtonElement>;
    expect(choices.length).toBe(10);
    expect(choices[0].disabled).toBeTrue();
    component.transportReady = true;
    fixture.detectChanges();
    choices[1].click();
    expect(created).toHaveBeenCalledOnceWith('connect-four');
    expect(choices[8].disabled).toBeTrue();
    component.extendedBoardsReady = true;
    fixture.detectChanges();
    choices[9].click();
    expect(created).toHaveBeenCalledWith('echo-crossing');
  });

  it('sends versioned moves only for the current player', () => {
    const component = new CallGamePanelComponent();
    let state = createCallGame('tic-tac-toe', 'game', 'host');
    state = applyCallGameAction(state, 'guest', { type: 'join', gameId: 'game', expectedRevision: 0 }).state;
    component.state = applyCallGameAction(state, 'host', { type: 'start', gameId: 'game', expectedRevision: 1 }).state;
    component.transportReady = true;
    component.currentUserId = 'spectator';
    const sent = spyOn(component.action, 'emit');
    component.move(0);
    expect(sent).not.toHaveBeenCalled();
    component.currentUserId = 'host';
    component.move(0);
    expect(sent).toHaveBeenCalledOnceWith({ type: 'move', gameId: 'game', expectedRevision: 2, index: 0 });
  });

  it('keeps closing the panel separate from changing the game or ending the call', async () => {
    await TestBed.configureTestingModule({ imports: [CallGamePanelComponent] }).compileComponents();
    const fixture = TestBed.createComponent(CallGamePanelComponent);
    const closed = spyOn(fixture.componentInstance.closed, 'emit');
    const action = spyOn(fixture.componentInstance.action, 'emit');
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('.close-game') as HTMLButtonElement).click();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(action).not.toHaveBeenCalled();
  });

  it('keeps the game text readable when the app uses the light theme', async () => {
    document.body.classList.add('nivra-light-theme');
    try {
      await TestBed.configureTestingModule({ imports: [CallGamePanelComponent] }).compileComponents();
      const fixture = TestBed.createComponent(CallGamePanelComponent);
      fixture.detectChanges();

      const panel = fixture.nativeElement.querySelector('.call-games') as HTMLElement;
      const title = fixture.nativeElement.querySelector('h2') as HTMLElement;
      expect(getComputedStyle(panel).backgroundColor).toBe('rgb(255, 255, 255)');
      expect(getComputedStyle(title).color).toBe('rgb(17, 24, 39)');
    } finally {
      document.body.classList.remove('nivra-light-theme');
    }
  });
});
