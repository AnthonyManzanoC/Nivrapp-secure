import { CallGameAction, CallGameKind, CallGameState, TRIVIA_QUESTION_COUNT, applyCallGameAction, createCallGame, reversiFlips } from './call-game-engine';

type Proposal = { type: 'join' | 'start' | 'rematch' | 'leave' } | { type: 'move'; index: number } | { type: 'answer'; optionIndex: number };
const action = (state: CallGameState, proposal: Proposal): CallGameAction => ({ ...proposal, gameId: state.id, expectedRevision: state.revision });
function accepted(state: CallGameState, sender: string, proposal: Proposal): CallGameState {
  const result = applyCallGameAction(state, sender, action(state, proposal));
  expect(result.accepted).withContext(result.error || 'expected accepted action').toBeTrue();
  return result.state;
}
function playing(kind: CallGameKind, extraPlayers: string[] = []): CallGameState {
  let state = createCallGame(kind, 'game-one', 'host');
  for (const id of ['guest', ...extraPlayers]) { state = accepted(state, id, { type: 'join' }); }
  return accepted(state, 'host', { type: 'start' });
}
function moves(state: CallGameState, indices: number[]): CallGameState {
  for (const index of indices) { state = accepted(state, state.turnUserId!, { type: 'move', index }); }
  return state;
}
function correctAnswer(state: CallGameState): number {
  const match = state.question!.prompt.match(/(\d+) ([+×−]) (\d+)/)!;
  const a = Number(match[1]); const b = Number(match[3]);
  return state.question!.options.indexOf(String(match[2] === '+' ? a + b : match[2] === '×' ? a * b : a - b));
}

describe('authoritative call game rules', () => {
  it('requires a real second player and reserves start control for the creator', () => {
    const initial = createCallGame('tic-tac-toe', 'game-one', 'host');
    expect(initial.playerIds).toEqual(['host']);
    expect(applyCallGameAction(initial, 'host', action(initial, { type: 'start' })).accepted).toBeFalse();
    const joined = accepted(initial, 'guest', { type: 'join' });
    expect(applyCallGameAction(joined, 'guest', action(joined, { type: 'start' })).accepted).toBeFalse();
    expect(applyCallGameAction(joined, 'spectator', action(joined, { type: 'join' })).accepted).toBeFalse();
    expect(initial.playerIds).toEqual(['host']);
    expect(initial.revision).toBe(0);
  });

  it('rejects stale, cross-game, spectator and out-of-turn moves without changing state', () => {
    const state = playing('tic-tac-toe');
    const move = action(state, { type: 'move', index: 0 });
    for (const [sender, proposal] of [
      ['guest', move], ['spectator', move],
      ['host', { ...move, expectedRevision: 0 }], ['host', { ...move, gameId: 'other' }],
    ] as Array<[string, CallGameAction]>) {
      const result = applyCallGameAction(state, sender, proposal);
      expect(result.accepted).toBeFalse();
      expect(result.state).toBe(state);
    }
    expect(state.board.every((cell) => cell === null)).toBeTrue();
  });

  it('detects a three-in-a-row win and rejects moves after the round', () => {
    const initial = playing('tic-tac-toe');
    const state = moves(initial, [0, 3, 1, 4, 2]);
    expect(state.status).toBe('finished');
    expect(state.winnerId).toBe('host');
    expect(state.scores['host']).toBe(1);
    expect(initial.board.every((cell) => cell === null)).toBeTrue();
    expect(applyCallGameAction(state, 'guest', action(state, { type: 'move', index: 5 })).accepted).toBeFalse();
  });

  it('recognizes a full-board draw and never treats wrapped rows as a line', () => {
    const draw = moves(playing('tic-tac-toe'), [0, 1, 2, 4, 3, 5, 7, 6, 8]);
    expect(draw.status).toBe('finished');
    expect(draw.draw).toBeTrue();
    expect(draw.winnerId).toBeNull();
    expect(moves(playing('tic-tac-toe'), [2, 0, 3, 8, 4]).status).toBe('playing');
  });

  it('applies gravity and detects four-in-a-row in every relevant direction', () => {
    for (const sequence of [[0, 1, 0, 1, 0, 1, 0], [0, 0, 1, 1, 2, 2, 3], [0, 1, 1, 2, 4, 2, 2, 3, 4, 3, 5, 3, 3]]) {
      const state = moves(playing('connect-four'), sequence);
      expect(state.status).toBe('finished');
      expect(state.winnerId).toBe('host');
      expect(state.board[35]).toBe('host');
    }
  });

  it('rejects full columns, occupied cells, fractional and out-of-range positions', () => {
    const fullColumn = moves(playing('connect-four'), [0, 0, 0, 0, 0, 0]);
    expect(applyCallGameAction(fullColumn, 'host', action(fullColumn, { type: 'move', index: 0 })).accepted).toBeFalse();
    for (const index of [-1, 7, 0.5, NaN, Infinity]) {
      expect(applyCallGameAction(fullColumn, 'host', action(fullColumn, { type: 'move', index })).accepted).toBeFalse();
    }
    const occupied = moves(playing('tic-tac-toe'), [0]);
    expect(applyCallGameAction(occupied, 'guest', action(occupied, { type: 'move', index: 0 })).accepted).toBeFalse();
  });

  it('scores each arithmetic answer once and advances only when the group answered', () => {
    let state = playing('trivia', ['third']);
    const first = state;
    const answer = correctAnswer(state);
    expect(answer).toBeGreaterThanOrEqual(0);
    state = accepted(state, 'host', { type: 'answer', optionIndex: answer });
    expect(state.scores['host']).toBe(10);
    expect(state.answeredPlayerIds).toEqual(['host']);
    expect(state.questionIndex).toBe(0);
    expect(applyCallGameAction(state, 'host', action(state, { type: 'answer', optionIndex: answer })).accepted).toBeFalse();
    state = accepted(state, 'guest', { type: 'answer', optionIndex: (answer + 1) % 4 });
    expect(state.scores['guest']).toBe(0);
    state = accepted(state, 'third', { type: 'answer', optionIndex: answer });
    expect(state.questionIndex).toBe(1);
    expect(state.answeredPlayerIds).toEqual([]);
    expect(Object.keys(state.question!)).toEqual(['prompt', 'options']);
    expect(first.scores['host']).toBe(0);
  });

  it('finishes five real trivia questions and calculates the winner', () => {
    let state = playing('trivia');
    for (let round = 0; round < TRIVIA_QUESTION_COUNT; round++) {
      const correct = correctAnswer(state);
      state = accepted(state, 'host', { type: 'answer', optionIndex: correct });
      state = accepted(state, 'guest', { type: 'answer', optionIndex: (correct + 1) % 4 });
    }
    expect(state.status).toBe('finished');
    expect(state.winnerId).toBe('host');
    expect(state.scores['host']).toBe(50);
    expect(state.scores['guest']).toBe(0);
  });

  it('accepts concurrent answers to the same question without accepting old rounds or questions', () => {
    const initial = playing('trivia');
    const choice = { ...action(initial, { type: 'answer', optionIndex: correctAnswer(initial) }),
      round: initial.round, questionIndex: initial.questionIndex };
    const first = applyCallGameAction(initial, 'host', choice);
    const second = applyCallGameAction(first.state, 'guest', choice);
    expect(first.accepted).toBeTrue();
    expect(second.accepted).toBeTrue();
    expect(second.state.scores).toEqual({ host: 10, guest: 10 });
    expect(second.state.questionIndex).toBe(1);
    expect(applyCallGameAction(second.state, 'host', { ...choice, expectedRevision: second.state.revision }).accepted).toBeFalse();
    expect(applyCallGameAction({ ...initial, round: 2 }, 'host', choice).accepted).toBeFalse();
  });

  it('handles a departing player without leaving trivia or a board waiting forever', () => {
    let state = playing('trivia', ['third']);
    const correct = correctAnswer(state);
    state = accepted(state, 'host', { type: 'answer', optionIndex: correct });
    state = accepted(state, 'guest', { type: 'answer', optionIndex: correct });
    state = accepted(state, 'third', { type: 'leave' });
    expect(state.playerIds).toEqual(['host', 'guest']);
    expect(state.questionIndex).toBe(1);
    const board = accepted(playing('connect-four'), 'guest', { type: 'leave' });
    expect(board.status).toBe('finished');
    expect(board.winnerId).toBe('host');
  });

  it('lets the host prepare a clean rematch and alternates the opening player', () => {
    const finished = moves(playing('tic-tac-toe'), [0, 3, 1, 4, 2]);
    expect(applyCallGameAction(finished, 'guest', action(finished, { type: 'rematch' })).accepted).toBeFalse();
    let next = accepted(finished, 'host', { type: 'rematch' });
    expect(next.status).toBe('lobby');
    expect(next.round).toBe(2);
    expect(next.board.every((cell) => cell === null)).toBeTrue();
    next = accepted(next, 'host', { type: 'start' });
    expect(next.turnUserId).toBe('guest');
  });
});

describe('additional multiplayer boards', () => {
  it('converts two bordering markers in Islas de luz and leaves diagonal or wrapped cells alone', () => {
    const setup = moves(playing('light-islands'), [0, 1, 15, 4]);
    const result = moves(setup, [5]);
    expect(result.scores).toEqual({ host: 5, guest: 0 });
    expect(result.board[1]).toBe('host');
    expect(result.board[4]).toBe('host');
    expect(setup.board[1]).toBe('guest');
    const edge = moves(playing('light-islands'), [7, 0, 14, 4, 3]);
    expect(edge.scores).toEqual({ host: 3, guest: 2 });
  });

  it('scores each adjacent rival in Cruce de ecos without diagonal or wraparound points', () => {
    const result = moves(playing('echo-crossing'), [0, 1, 4, 5, 13, 15, 8, 9]);
    expect(result.scores).toEqual({ host: 0, guest: 4 });
    expect(moves(playing('echo-crossing'), [3, 4]).scores).toEqual({ host: 0, guest: 0 });
  });

  it('completes both new games, checks the actual score, and resets a rematch', () => {
    for (const kind of ['light-islands', 'echo-crossing'] as const) {
      const finished = moves(playing(kind), Array.from({ length: 16 }, (_, index) => index));
      expect(finished.status).toBe('finished');
      const { host, guest } = finished.scores;
      expect(finished.winnerId).toBe(host === guest ? null : host > guest ? 'host' : 'guest');
      expect(finished.draw).toBe(host === guest);
      expect(applyCallGameAction(finished, 'host', action(finished, { type: 'move', index: 1 })).accepted).toBeFalse();
      const rematch = accepted(finished, 'host', { type: 'rematch' });
      expect(rematch.board).toEqual(Array(16).fill(null));
      expect(rematch.scores).toEqual({ host: 0, guest: 0 });
      expect(accepted(rematch, 'host', { type: 'start' }).turnUserId).toBe('guest');
    }
  });

  it('wins gomoku diagonally without wrapping rows', () => {
    const state = moves(playing('gomoku'), [0,1,9,2,18,3,27,4,36]);
    expect(state.winnerId).toBe('host'); expect(state.status).toBe('finished');
    const edge = moves(playing('gomoku'), [6,16,7,17,8,18,9,19,10]);
    expect(edge.status).toBe('playing');
  });
  it('rejects illegal take-away counts and awards the final coin', () => {
    let state = playing('take-away');
    for (const index of [0,4,1.5,-1]) expect(applyCallGameAction(state,'host',action(state,{type:'move',index})).accepted).toBeFalse();
    state = moves(state,[3,3,3,3,3,3,3]);
    expect(state.status).toBe('finished'); expect(state.winnerId).toBe('host');
    expect(state.board.filter(cell => cell === null).length).toBe(0);
    state = accepted(state,'host',{type:'rematch'});
    expect(state.board.every(cell => cell === null)).toBeTrue();
  });
});

describe('Reversi and Hex in a live call', () => {
 it('initializes a real Reversi board and flips only enclosed pieces without mutating the previous state', () => {
  const state=playing('reversi');expect(state.board.length).toBe(36);expect(state.board.filter(Boolean).length).toBe(4);
  expect(reversiFlips(state.board,9,'host','guest')).toEqual([15]);
  const next=accepted(state,'host',{type:'move',index:9});
  expect(next.board[15]).toBe('host');expect(state.board[15]).toBe('guest');expect(next.turnUserId).toBe('guest');
  expect(applyCallGameAction(state,'host',action(state,{type:'move',index:0})).accepted).toBeFalse();
 });
 it('never wraps a Reversi capture around a row edge', () => {
  const board=Array<string|null>(36).fill(null);board[6]='guest';board[7]='host';
  expect(reversiFlips(board,5,'host','guest')).toEqual([]);
 });
 it('finishes a complete legal Reversi round and awards the majority, including forced passes', () => {
  let state=playing('reversi');let moves=0;
  while(state.status==='playing' && moves++<65){
   const player=state.turnUserId!,rival=state.playerIds.find(id=>id!==player)!;
   const index=state.board.findIndex((cell,i)=>cell===null&&reversiFlips(state.board,i,player,rival).length>0);
   expect(index).toBeGreaterThanOrEqual(0);if(index<0)break;
   state=accepted(state,player,{type:'move',index});
  }
  expect(state.status).toBe('finished');expect(state.turnUserId).toBeNull();
  const a=state.board.filter(v=>v==='host').length,b=state.board.filter(v=>v==='guest').length;
  expect(state.winnerId).toBe(a===b?null:a>b?'host':'guest');
 });
 it('connects top to bottom for the first Hex player',()=>{
  const state=moves(playing('hex'),[0,1,5,2,10,3,15,4,20]);
  expect(state.status).toBe('finished');expect(state.winnerId).toBe('host');
 });
 it('connects left to right for the second Hex player',()=>{
  const state=moves(playing('hex'),[0,5,10,6,20,7,12,8,24,9]);
  expect(state.status).toBe('finished');expect(state.winnerId).toBe('guest');
 });
 it('rejects row wrapping and a nonadjacent diagonal in Hex',()=>{
  for(const indices of [[4,5,10,15],[0,6,12,18]]){
   const state=playing('hex');for(const i of indices)state.board[i]='host';
   const next=accepted(state,'host',{type:'move',index:indices[0]===4?20:24});
   expect(next.status).toBe('playing');expect(next.winnerId).toBeNull();
  }
 });
 it('blocks spectators, stale moves, occupied cells and invalid coordinates in both games',()=>{
  for(const kind of ['reversi','hex'] as const){const state=playing(kind);
   expect(applyCallGameAction(state,'outsider',action(state,{type:'move',index:0})).accepted).toBeFalse();
   for(const index of [-1,999,0.5,NaN])expect(applyCallGameAction(state,'host',action(state,{type:'move',index})).accepted).toBeFalse();
   expect(applyCallGameAction(state,'host',{type:'move',gameId:state.id,expectedRevision:state.revision-1,index:9}).accepted).toBeFalse();
  }
 });
});

describe('Puntos y cajas',()=>{
 it('captures adjacent boxes, repeats the capturing turn and finishes by actual box scores',()=>{
  let state=playing('dots-boxes');state=moves(state,[0,1,2,3,6,8]);const previous=state;
  state=accepted(state,'host',{type:'move',index:7});expect(state.scores['host']).toBe(2);expect(state.turnUserId).toBe('host');expect(previous.scores['host']).toBe(0);
  state=moves(state,[4,5,9,11,10]);expect(state.status).toBe('finished');expect(state.winnerId).toBe('host');expect(state.scores['host']).toBe(4);
 });
 it('rejects an occupied line, a box index, spectators and stale moves',()=>{
  const state=moves(playing('dots-boxes'),[0]);
  for(const index of [0,12,-1,999])expect(applyCallGameAction(state,'guest',action(state,{type:'move',index})).accepted).toBeFalse();
  expect(applyCallGameAction(state,'outsider',action(state,{type:'move',index:1})).accepted).toBeFalse();
 });
});
