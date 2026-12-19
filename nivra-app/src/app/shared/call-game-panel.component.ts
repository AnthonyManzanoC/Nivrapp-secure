import { TransientNoticeDirective } from './transient-notice.directive';
import { CommonModule } from '@angular/common';
import { Component, EventEmitter, Input, Output } from '@angular/core';
import { CallGameAction, CallGameKind, CallGameState, TRIVIA_QUESTION_COUNT, reversiFlips } from '../core/games/call-game-engine';
import { isExtendedCallGame } from '../core/games/call-game-kinds';

@Component({
  selector: 'app-call-game-panel',
  standalone: true,
  imports: [TransientNoticeDirective, CommonModule],
  templateUrl: './call-game-panel.component.html',
  styleUrls: ['./call-game-panel.component.scss'],
})
export class CallGamePanelComponent {
  @Input() state: CallGameState | null = null;
  @Input() currentUserId = '';
  @Input() participants: Array<{ userId: string; label: string }> = [];
  @Input() transportReady = false;
  @Input() extendedBoardsReady = false;
  @Input() error = '';
  @Input() activeGameAvailable = false;
  @Output() resume = new EventEmitter<void>();
  @Output() create = new EventEmitter<CallGameKind>();
  @Output() action = new EventEmitter<CallGameAction>();
  @Output() closed = new EventEmitter<void>();
  @Output() catalogue = new EventEmitter<void>();
  readonly questionCount = TRIVIA_QUESTION_COUNT;
  readonly columns = [0, 1, 2, 3, 4, 5, 6];
  readonly rows = [0, 1, 2, 3, 4, 5];
  private lastPlay?: { key: string; time: number };
  readonly choices: Array<{ kind: CallGameKind; title: string; symbol: string; description: string }> = [
    { kind: 'tic-tac-toe', title: '3 en raya', symbol: '× ○', description: 'Forma una línea antes que tu rival.' },
    { kind: 'connect-four', title: '4 en línea', symbol: '● ●', description: 'Deja caer fichas y conecta cuatro.' },
    { kind: 'gomoku', title: 'Cinco en línea', symbol: '● ○', description: 'Tablero de 8 × 8. Conecta cinco piedras en cualquier dirección.' },
    { kind: 'take-away', title: 'La última ficha', symbol: '21', description: 'Retira 1, 2 o 3 fichas. Quien toma la última gana.' },
    { kind: 'trivia', title: 'Reto de cálculo', symbol: '+ ×', description: 'Cinco preguntas para jugar en grupo.' },
    { kind: 'reversi', title: 'Reversi', symbol: '◐', description: 'Encierra fichas rivales. Gana quien conquista más casillas.' },
    { kind: 'hex', title: 'Hex', symbol: '⬡', description: 'Conecta tus dos bordes con un camino de fichas.' },
    { kind: 'dots-boxes', title: 'Puntos y cajas', symbol: '•─•', description: 'Cierra cajas para sumar puntos y repetir turno.' },
    { kind: 'light-islands', title: 'Islas de luz', symbol: '✦', description: 'Coloca una ficha junto a dos o más del rival para convertirlas. Gana quien ocupe más casillas al llenar el tablero.' },
    { kind: 'echo-crossing', title: 'Cruce de ecos', symbol: '◇', description: 'Al colocar tu ficha, sumas un punto por cada ficha rival que toque por un lado. Gana el mayor puntaje al llenar el tablero.' },
  ];
  readonly isExtendedCallGame = isExtendedCallGame;

  remaining(): number { return this.state?.board.filter(cell => cell === null).length ?? 0; }
  discCount(player: string): number { return this.state?.board.filter(cell => cell === player).length ?? 0; }

  columnLabel(column: number): string {
    const board = this.state?.board;
    if (!board) return '';
    const pieces = this.rows.map(row => board[row * 7 + column]).filter(Boolean).reverse();
    const contents = pieces.length ? 'Desde abajo: ' + pieces.map(id => this.label(id)).join(', ') : 'Vacía';
    return (board[column] ? 'Columna llena ' : 'Dejar ficha en columna ') + (column + 1) + '. ' + contents;
  }
  readonly dotsCells = Array.from({length:25}, (_, index) => {
    const row = Math.floor(index / 5), col = index % 5;
    return row % 2 === 0 && col % 2 === 0 ? {kind:'dot',index:-1}
      : row % 2 === 0 ? {kind:'horizontal',index:row / 2 * 2 + (col - 1) / 2}
      : col % 2 === 0 ? {kind:'vertical',index:6 + (row - 1) / 2 * 3 + col / 2}
      : {kind:'box',index:12 + (row - 1) / 2 * 2 + (col - 1) / 2};
  });

  legalMove(index: number): boolean {
    const s = this.state;
    if (!s || !Number.isInteger(index) || s.kind === 'trivia') return false;
    if (s.kind === 'take-away') return index >= 1 && index <= 3 && index <= this.remaining();
    if (s.board[index] !== null || (s.kind === 'dots-boxes' && index >= 12) ||
        (s.kind === 'connect-four' && index >= this.columns.length)) return false;
    if (s.kind !== 'reversi') return true;
    return reversiFlips(s.board, index, this.currentUserId, s.playerIds.find(id => id !== this.currentUserId) || '').length > 0;
  }

  label(userId: string | null): string {
    if (userId === this.currentUserId) { return 'Tú'; }
    return this.participants.find((person) => person.userId === userId)?.label || 'Participante';
  }

  rules(): string { return this.choices.find(choice => choice.kind === this.state?.kind)?.description ?? ''; }
  title(): string { return this.choices.find((choice) => choice.kind === this.state?.kind)?.title || 'Juegos en llamada'; }
  isHost(): boolean { return this.state?.hostUserId === this.currentUserId; }
  hasJoined(): boolean { return this.state?.playerIds.includes(this.currentUserId) === true; }
  myTurn(): boolean { return this.state?.status === 'playing' && this.state.turnUserId === this.currentUserId; }
  hasAnswered(): boolean { return this.state?.answeredPlayerIds.includes(this.currentUserId) === true; }
  canJoin(): boolean {
    return this.state?.status === 'lobby' && !this.hasJoined() && this.state.playerIds.length < (this.state.kind === 'trivia' ? 12 : 2);
  }

  statusLabel(): string {
    const state = this.state;
    if (!state) { return ''; }
    if (state.status === 'finished') {
      if (state.draw) { return '¡Empate!'; }
      return state.winnerId === this.currentUserId ? '¡Ganaste la ronda!' : `${this.label(state.winnerId)} ganó la ronda`;
    }
    if (!this.transportReady) return 'Partida en espera mientras se restablece la conexión.';
    if (state.status === 'lobby') {
      return state.playerIds.length < 2 ? 'Esperando a otra persona de la llamada' : 'Todo listo. El anfitrión puede comenzar.';
    }
    if (!this.hasJoined()) { return 'Estás viendo la partida'; }
    if (state.kind === 'trivia') {
      return this.hasAnswered() ? 'Respuesta enviada. Esperando al grupo…' : 'Elige tu respuesta';
    }
    return this.myTurn() ? 'Tu turno' : `Turno de ${this.label(state.turnUserId)}`;
  }

  symbol(userId: string | null): string { return userId ? (userId === this.state?.playerIds[0] ? '×' : '○') : ''; }

  canCreate(kind: CallGameKind): boolean {
    return this.transportReady && !this.activeGameAvailable && (!isExtendedCallGame(kind) || this.extendedBoardsReady);
  }

  choose(kind: CallGameKind): void {
    if (this.canCreate(kind)) this.create.emit(kind);
  }

  dispatch(type: 'join' | 'start' | 'rematch' | 'leave'): void {
    if (!this.state || !this.transportReady) { return; }
    this.action.emit({ type, gameId: this.state.id, expectedRevision: this.state.revision });
  }

  move(index: number): void {
    if (!this.state || !this.transportReady || !this.myTurn() || !this.hasJoined() ||
        !this.legalMove(index) || this.duplicatePlay(this.state)) return;
    this.action.emit({ type: 'move', gameId: this.state.id, expectedRevision: this.state.revision, index });
  }

  answer(optionIndex: number): void {
    if (!this.state || !this.transportReady || !this.hasJoined() || this.hasAnswered() || this.state.status !== 'playing' ||
        this.state.kind !== 'trivia' || !this.state.question || !Number.isInteger(optionIndex) ||
        optionIndex < 0 || optionIndex >= this.state.question.options.length || this.duplicatePlay(this.state)) return;
    this.action.emit({ type: 'answer', gameId: this.state.id, expectedRevision: this.state.revision, optionIndex,
      round: this.state.round, questionIndex: this.state.questionIndex });
  }

  // A peer can answer the same question while our own response is still in flight.
  // Suppress accidental double taps, but let a lost packet be retried.
  private duplicatePlay(state: CallGameState): boolean {
    const key = JSON.stringify([state.id, this.currentUserId, state.round, state.kind,
      state.kind === 'trivia' ? state.questionIndex : state.revision]);
    const time = performance.now();
    if (this.lastPlay?.key === key && time - this.lastPlay.time < 600) return true;
    this.lastPlay = { key, time };
    return false;
  }
}
