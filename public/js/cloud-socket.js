// Dual-Mode Transport: Socket.IO (Local LAN) + PeerJS WebRTC (Vercel / Cloud Static Hosting)
(function () {
  const PEER_PREFIX = 'pulau-apung-v1-';

  window.createGameSocket = function (role = 'student') {
    const isLocalOrLAN = (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1' ||
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(window.location.hostname)
    );

    // 1. Local Node.js Server Mode (only on localhost / LAN IP when Socket.IO is present)
    if (isLocalOrLAN && typeof io !== 'undefined') {
      return io();
    }

    // 2. Cloud Static Mode (Vercel) via PeerJS WebRTC
    const listeners = {};
    function trigger(event, data) {
      if (listeners[event]) {
        listeners[event].forEach((fn) => fn(data));
      }
    }

    const socketObj = {
      id: null,
      isCloudMode: true,
      on(event, fn) {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(fn);
      },
      emit(event, payload, cb) {
        if (role === 'host') {
          handleHostEmit(event, payload, cb);
        } else {
          handleStudentEmit(event, payload, cb);
        }
      }
    };

    // ================= HOST CLOUD LOGIC =================
    let hostPeer = null;
    const conns = {};
    const localBots = {};
    const roomState = {
      code: null,
      questions: [],
      duration: 15,
      currentIndex: -1,
      players: {}
    };

    function broadcastToStudents(msg) {
      Object.values(conns).forEach((conn) => {
        if (conn && conn.open) conn.send(msg);
      });
    }

    function sendQuestionToAll() {
      const q = roomState.questions[roomState.currentIndex];
      if (!q) return;

      Object.values(roomState.players).forEach((p) => {
        p.island = null;
      });

      const qData = {
        index: roomState.currentIndex,
        total: roomState.questions.length,
        category: q.category || 'Umum',
        question: q.question,
        options: q.options,
        duration: q.duration || roomState.duration,
        correct: q.correct
      };

      broadcastToStudents({ type: 'new_question', data: qData });
      Object.values(localBots).forEach((botTrigger) => botTrigger('new_question', qData));
      trigger('new_question', qData);
    }

    function startHostPeer(cb) {
      const pin = String(Math.floor(1000 + Math.random() * 9000));
      const peer = new Peer(PEER_PREFIX + pin, { debug: 0 });

      peer.on('open', () => {
        hostPeer = peer;
        roomState.code = pin;
        window.__localPeerHost = {
          registerBot(botId, name, avatar, botTrigger) {
            const player = { id: botId, name, avatar, island: null, score: 0 };
            roomState.players[botId] = player;
            localBots[botId] = botTrigger;
            trigger('player_joined', {
              player,
              totalPlayers: Object.keys(roomState.players).length
            });
          },
          chooseIsland(botId, island) {
            const p = roomState.players[botId];
            if (p) {
              p.island = island;
              trigger('player_moved', {
                playerId: p.id,
                name: p.name,
                avatar: p.avatar,
                island
              });
            }
          }
        };
        if (cb) cb({ success: true, roomCode: pin });
      });

      peer.on('error', (err) => {
        if (err && err.type === 'unavailable-id') {
          peer.destroy();
          startHostPeer(cb);
        } else {
          console.error('PeerJS Host error:', err);
        }
      });

      peer.on('connection', (conn) => {
        conn.on('data', (msg) => {
          if (!msg || !msg.type) return;

          if (msg.type === 'join_room') {
            const pid = conn.peer;
            const player = {
              id: pid,
              name: msg.name || 'Siswa',
              avatar: msg.avatar || '🐰',
              island: null,
              score: 0
            };
            roomState.players[pid] = player;
            conns[pid] = conn;
            conn.send({ type: 'join_ok', roomCode: roomState.code, playerId: pid });
            trigger('player_joined', {
              player,
              totalPlayers: Object.keys(roomState.players).length
            });
          } else if (msg.type === 'choose_island') {
            const p = roomState.players[conn.peer];
            if (p) {
              p.island = msg.island;
              trigger('player_moved', {
                playerId: p.id,
                name: p.name,
                avatar: p.avatar,
                island: msg.island
              });
            }
          }
        });

        conn.on('close', () => {
          delete roomState.players[conn.peer];
          delete conns[conn.peer];
          trigger('player_left', {
            playerId: conn.peer,
            totalPlayers: Object.keys(roomState.players).length
          });
        });
      });
    }

    function handleHostEmit(event, payload, cb) {
      if (event === 'create_room') {
        roomState.questions = (payload && payload.questions) || [];
        roomState.duration = (payload && payload.duration) || 15;
        startHostPeer(cb);
      } else if (event === 'update_questions') {
        roomState.questions = (payload && payload.questions) || [];
      } else if (event === 'start_game') {
        roomState.currentIndex = 0;
        Object.values(roomState.players).forEach((p) => {
          p.score = 0;
          p.island = null;
        });
        sendQuestionToAll();
      } else if (event === 'reveal_answer') {
        const q = roomState.questions[roomState.currentIndex];
        if (!q) return;
        const correctIsland = q.correct;
        const results = [];

        Object.values(roomState.players).forEach((p) => {
          const isCorrect = p.island === correctIsland;
          const pointsAdded = isCorrect ? 150 : 10;
          p.score += pointsAdded;
          const resObj = {
            id: p.id,
            name: p.name,
            isCorrect,
            pointsAdded,
            totalScore: p.score,
            correctIsland,
            explanation: q.explanation || ''
          };
          results.push(resObj);

          if (conns[p.id] && conns[p.id].open) {
            conns[p.id].send({ type: 'round_result', data: resObj });
          }
          if (localBots[p.id]) {
            localBots[p.id]('round_result', resObj);
          }
        });

        trigger('round_revealed', {
          correctIsland,
          explanation: q.explanation || '',
          results
        });
      } else if (event === 'next_question') {
        roomState.currentIndex++;
        if (roomState.currentIndex >= roomState.questions.length) {
          const leaderboard = Object.values(roomState.players).sort((a, b) => b.score - a.score);
          broadcastToStudents({ type: 'game_over', leaderboard });
          Object.values(localBots).forEach((botTrigger) =>
            botTrigger('game_over', { leaderboard })
          );
          trigger('game_over', { leaderboard });
        } else {
          sendQuestionToAll();
        }
      }
    }

    // ================= STUDENT CLOUD LOGIC =================
    let studentPeer = null;
    let activeConn = null;
    let isLocalBot = false;
    const localBotId = 'bot-' + Math.random().toString(36).slice(2, 9);

    function handleStudentEmit(event, payload, cb) {
      if (event === 'join_room') {
        // Fast path for demo bots spawned in host browser
        if (window.__localPeerHost) {
          isLocalBot = true;
          socketObj.id = localBotId;
          window.__localPeerHost.registerBot(
            localBotId,
            payload.name,
            payload.avatar,
            trigger
          );
          if (cb) cb({ success: true, roomCode: payload.roomCode });
          return;
        }

        if (studentPeer) {
          try { studentPeer.destroy(); } catch (e) {}
        }

        let settled = false;
        const failTimeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            if (cb) {
              cb({
                success: false,
                message: 'Room PIN tidak ditemukan atau layar guru belum siap!'
              });
            }
          }
        }, 10000);

        studentPeer = new Peer({ debug: 0 });
        studentPeer.on('open', (myId) => {
          socketObj.id = myId;
          const conn = studentPeer.connect(PEER_PREFIX + payload.roomCode, {
            reliable: true
          });
          activeConn = conn;

          conn.on('open', () => {
            conn.send({
              type: 'join_room',
              name: payload.name,
              avatar: payload.avatar
            });
          });

          conn.on('data', (msg) => {
            if (!msg || !msg.type) return;
            if (msg.type === 'join_ok') {
              if (!settled) {
                settled = true;
                clearTimeout(failTimeout);
                socketObj.id = msg.playerId;
                if (cb) cb({ success: true, roomCode: msg.roomCode });
              }
            } else if (msg.type === 'new_question') {
              trigger('new_question', msg.data);
            } else if (msg.type === 'round_result') {
              trigger('round_result', msg.data);
            } else if (msg.type === 'game_over') {
              trigger('game_over', { leaderboard: msg.leaderboard });
            }
          });

          conn.on('close', () => {
            trigger('host_disconnected', { message: 'Guru telah menutup sesi ruangan.' });
          });

          conn.on('error', () => {
            if (!settled) {
              settled = true;
              clearTimeout(failTimeout);
              if (cb) cb({ success: false, message: 'Gagal terhubung ke Room!' });
            }
          });
        });

        studentPeer.on('error', () => {
          if (!settled) {
            settled = true;
            clearTimeout(failTimeout);
            if (cb) cb({ success: false, message: 'Kode PIN Room tidak ditemukan!' });
          }
        });
      } else if (event === 'choose_island') {
        if (isLocalBot && window.__localPeerHost) {
          window.__localPeerHost.chooseIsland(localBotId, payload.island);
        } else if (activeConn && activeConn.open) {
          activeConn.send({ type: 'choose_island', island: payload.island });
        }
      }
    }

    return socketObj;
  };
})();
