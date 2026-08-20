const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

const WORDS = [
  "chat","maison","soleil","voiture","arbre","fleur","poisson","montagne","avion","bateau",
  "chapeau","lunettes","guitare","piano","fusée","robot","dragon","château","pizza","glace",
  "papillon","serpent","tortue","éléphant","girafe","lion","zèbre","pingouin","dauphin","requin",
  "vélo","train","hélicoptère","fantôme","sorcière","vampire","clown","pirate","cowboy","astronaute",
  "arc-en-ciel","nuage","étoile","planète","volcan","cascade","île","désert","forêt","jungle",
  "téléphone","ordinateur","télévision","horloge","lampe","cadeau","ballon","cerf-volant","parapluie","échelle",
  "escargot","abeille","araignée","hibou","renard","ours","singe","kangourou","koala","panda",
  "gâteau","hamburger","frites","sandwich","fromage","pain","œuf","carotte","tomate","banane",
  "footballeur","danseuse","chanteur","cuisinier","docteur","pompier","policier","professeur","peintre","musicien",
  "sac à dos","valise","clé","porte","fenêtre","escalier","pont","tour","phare","moulin"
];

const rooms = new Map();

function createRoom(roomId) {
  return {
    id: roomId,
    players: [],
    drawerIndex: 0,
    currentWord: null,
    revealedIndices: new Set(),
    roundActive: false,
    roundTimer: null,
    hintTimer: null,
    timeLeft: 80,
    scores: {},
    wordChoices: [],
    strokes: []
  };
}

function pickWordChoices() {
  const shuffled = [...WORDS].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, 3);
}

function broadcast(room, data, exceptWs = null) {
  const msg = JSON.stringify(data);
  room.players.forEach(p => {
    if (p.ws !== exceptWs && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(msg);
    }
  });
}

function maskWord(word, revealed) {
  return word
    .split('')
    .map((ch, i) => {
      if (ch === ' ' || ch === '-') return ch;
      return revealed.has(i) ? ch : '_';
    })
    .join(' ');
}

function startRound(room) {
  room.roundActive = false;
  room.currentWord = null;
  room.revealedIndices = new Set();
  room.wordChoices = pickWordChoices();
  room.strokes = [];

  const drawer = room.players[room.drawerIndex];
  const guesser = room.players[1 - room.drawerIndex];

  if (!drawer || !guesser) return;

  broadcast(room, { type: 'clear' });

  drawer.ws.send(JSON.stringify({
    type: 'chooseWord',
    choices: room.wordChoices
  }));

  guesser.ws.send(JSON.stringify({
    type: 'waitingForWord',
    drawerName: drawer.name
  }));

  broadcast(room, {
    type: 'roleUpdate',
    drawerName: drawer.name,
    guesserName: guesser.name
  });
}

function beginTimedRound(room, word) {
  room.currentWord = word;
  room.roundActive = true;
  room.timeLeft = 80;
  room.revealedIndices = new Set();

  const drawer = room.players[room.drawerIndex];
  const guesser = room.players[1 - room.drawerIndex];

  if (drawer) {
    drawer.ws.send(JSON.stringify({ type: 'roundStart', word: word, isDrawer: true, timeLeft: room.timeLeft }));
  }
  if (guesser) {
    guesser.ws.send(JSON.stringify({
      type: 'roundStart',
      word: maskWord(word, room.revealedIndices),
      isDrawer: false,
      timeLeft: room.timeLeft
    }));
  }

  clearInterval(room.roundTimer);
  clearInterval(room.hintTimer);

  room.roundTimer = setInterval(() => {
    room.timeLeft--;
    broadcast(room, { type: 'timeUpdate', timeLeft: room.timeLeft });

    if (room.timeLeft <= 0) {
      endRound(room, false);
    }
  }, 1000);

  const wordLength = word.replace(/[^a-zA-Zà-üÀ-Ü]/g, '').length;
  const maxHints = Math.min(Math.floor(wordLength / 2), 4);
  let hintsGiven = 0;

  room.hintTimer = setInterval(() => {
    if (hintsGiven >= maxHints || room.timeLeft <= 15) {
      clearInterval(room.hintTimer);
      return;
    }
    const availableIndices = [];
    for (let i = 0; i < word.length; i++) {
      if (word[i] !== ' ' && word[i] !== '-' && !room.revealedIndices.has(i)) {
        availableIndices.push(i);
      }
    }
    if (availableIndices.length === 0) return;
    const randIdx = availableIndices[Math.floor(Math.random() * availableIndices.length)];
    room.revealedIndices.add(randIdx);
    hintsGiven++;

    const guesser = room.players[1 - room.drawerIndex];
    if (guesser) {
      guesser.ws.send(JSON.stringify({
        type: 'hintUpdate',
        word: maskWord(word, room.revealedIndices)
      }));
    }
  }, 12000);
}

function endRound(room, guessed, points = 0) {
  clearInterval(room.roundTimer);
  clearInterval(room.hintTimer);
  room.roundActive = false;

  if (guessed) {
    const guesser = room.players[1 - room.drawerIndex];
    const drawer = room.players[room.drawerIndex];
    if (guesser) room.scores[guesser.id] = (room.scores[guesser.id] || 0) + points;
    if (drawer) room.scores[drawer.id] = (room.scores[drawer.id] || 0) + 25;
  }

  broadcast(room, {
    type: 'roundEnd',
    word: room.currentWord,
    guessed: guessed,
    scores: room.players.map(p => ({ name: p.name, score: room.scores[p.id] || 0 }))
  });

  room.drawerIndex = 1 - room.drawerIndex;

  setTimeout(() => {
    if (room.players.length === 2) {
      startRound(room);
    }
  }, 4000);
}

wss.on('connection', (ws) => {
  let currentRoom = null;
  let playerId = Math.random().toString(36).substr(2, 9);
  let playerName = null;

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return;
    }

    if (data.type === 'join') {
      const roomId = data.room;
      playerName = data.name || 'Joueur';

      if (!rooms.has(roomId)) {
        rooms.set(roomId, createRoom(roomId));
      }
      const room = rooms.get(roomId);

      if (room.players.length >= 2) {
        ws.send(JSON.stringify({ type: 'error', message: 'Salon complet (2 joueurs max)' }));
        return;
      }

      currentRoom = room;
      room.players.push({ ws, id: playerId, name: playerName });
      room.scores[playerId] = room.scores[playerId] || 0;

      ws.send(JSON.stringify({ type: 'joined', playerId, playerCount: room.players.length }));

      broadcast(room, {
        type: 'playerList',
        players: room.players.map(p => p.name)
      });

      if (room.players.length === 2) {
        broadcast(room, { type: 'gameReady' });
        setTimeout(() => startRound(room), 1000);
      }
    }

    if (data.type === 'chooseWord' && currentRoom) {
      if (currentRoom.wordChoices.includes(data.word)) {
        beginTimedRound(currentRoom, data.word);
      }
    }

    if (data.type === 'draw' && currentRoom) {
      currentRoom.strokes.push(data.stroke);
      broadcast(currentRoom, { type: 'draw', stroke: data.stroke }, ws);
    }

    if (data.type === 'clear' && currentRoom) {
      currentRoom.strokes = [];
      broadcast(currentRoom, { type: 'clear' }, ws);
    }

    if (data.type === 'undo' && currentRoom) {
      currentRoom.strokes.pop();
      broadcast(currentRoom, { type: 'undo' }, ws);
    }

    if (data.type === 'typing' && currentRoom) {
      broadcast(currentRoom, { type: 'typing', text: data.text, name: playerName }, ws);
    }

    if (data.type === 'chatMessage' && currentRoom) {
      const room = currentRoom;
      const isGuesser = room.players[1 - room.drawerIndex] &&
                         room.players[1 - room.drawerIndex].ws === ws;

      broadcast(room, { type: 'chatMessage', name: playerName, text: data.text });

      if (room.roundActive && isGuesser && room.currentWord) {
        const guess = data.text.trim().toLowerCase();
        const answer = room.currentWord.trim().toLowerCase();
        if (guess === answer) {
          const points = Math.max(10, Math.floor((room.timeLeft / 80) * 90));
          broadcast(room, { type: 'correctGuess', name: playerName, word: room.currentWord });
          endRound(room, true, points);
        }
      }
    }

    if (data.type === 'reaction' && currentRoom) {
      broadcast(currentRoom, { type: 'reaction', emoji: data.emoji, name: playerName });
    }
  });

  ws.on('close', () => {
    if (currentRoom) {
      currentRoom.players = currentRoom.players.filter(p => p.ws !== ws);
      clearInterval(currentRoom.roundTimer);
      clearInterval(currentRoom.hintTimer);
      broadcast(currentRoom, { type: 'playerLeft', name: playerName });

      if (currentRoom.players.length === 0) {
        rooms.delete(currentRoom.id);
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Server running on port ' + PORT));