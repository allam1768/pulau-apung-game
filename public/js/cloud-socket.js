// Dual-Mode Transport: Socket.IO (Local LAN) + MQTT over TLS WebSocket (Vercel Cross-Device)
(function () {
  const MQTT_BROKER = 'wss://broker.emqx.io:8084/mqtt';
  const TOPIC_PREFIX = 'pulau-apung-v2/';

  window.createGameSocket = function (role = 'student') {
    const isLocalOrLAN = (
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1' ||
      /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(window.location.hostname)
    );

    // 1. Local Node.js Server Mode (Socket.IO on localhost / LAN IP)
    if (isLocalOrLAN && typeof io !== 'undefined') {
      return io();
    }

    // 2. Cloud Mode (Vercel) via MQTT over WebSocket (Works across Laptop <-> HP on any network!)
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
    let hostClient = null;
    const localBots = {};
    const roomState = {
      code: null,
      questions: [],
      duration: 15,
      currentIndex: -1,
      players: {}
    };

    function publishHost(subtopic, msgObj) {
      if (hostClient && hostClient.connected && roomState.code) {
        hostClient.publish(
          `${TOPIC_PREFIX}${roomState.code}/${subtopic}`,
          JSON.stringify(msgObj),
          { qos: 1 }
        );
      }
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

      publishHost('to-all', { type: 'new_question', data: qData });
      Object.values(localBots).forEach((botTrigger) => botTrigger('new_question', qData));
      trigger('new_question', qData);
    }

    function startHostMQTT(cb) {
      const pin = String(Math.floor(1000 + Math.random() * 9000));
      const clientId = `pa_host_${pin}_${Math.random().toString(36).slice(2, 7)}`;
      const client = mqtt.connect(MQTT_BROKER, {
        clientId,
        clean: true,
        connectTimeout: 10000,
        reconnectPeriod: 3000
      });

      let initialized = false;
      client.on('connect', () => {
        hostClient = client;
        roomState.code = pin;
        client.subscribe(`${TOPIC_PREFIX}${pin}/to-host`, { qos: 1 }, (err) => {
          if (err) {
            console.error('MQTT host subscribe error:', err);
            return;
          }
          if (!initialized) {
            initialized = true;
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
          }
        });
      });

      client.on('message', (topic, messageBuffer) => {
        let msg;
        try {
          msg = JSON.parse(messageBuffer.toString());
        } catch (e) {
          return;
        }
        if (!msg || !msg.type) return;

        if (msg.type === 'join_room' && msg.studentId) {
          const pid = msg.studentId;
          const player = {
            id: pid,
            name: msg.name || 'Siswa',
            avatar: msg.avatar || '🐰',
            island: null,
            score: 0
          };
          roomState.players[pid] = player;
          publishHost(`to-student/${pid}`, {
            type: 'join_ok',
            roomCode: roomState.code,
            playerId: pid
          });
          trigger('player_joined', {
            player,
            totalPlayers: Object.keys(roomState.players).length
          });
        } else if (msg.type === 'choose_island' && msg.studentId) {
          const p = roomState.players[msg.studentId];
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

      client.on('error', (err) => {
        console.error('MQTT Host error:', err);
      });
    }

    function handleHostEmit(event, payload, cb) {
      if (event === 'create_room') {
        roomState.questions = (payload && payload.questions) || [];
        roomState.duration = (payload && payload.duration) || 15;
        startHostMQTT(cb);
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

          if (localBots[p.id]) {
            localBots[p.id]('round_result', resObj);
          } else {
            publishHost(`to-student/${p.id}`, { type: 'round_result', data: resObj });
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
          publishHost('to-all', { type: 'game_over', leaderboard });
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
    let studentClient = null;
    let joinedRoomCode = null;
    let isLocalBot = false;
    const studentId = 's_' + Math.random().toString(36).slice(2, 10);

    function handleStudentEmit(event, payload, cb) {
      if (event === 'join_room') {
        // Fast path for demo bots spawned inside host browser
        if (window.__localPeerHost) {
          isLocalBot = true;
          socketObj.id = studentId;
          window.__localPeerHost.registerBot(
            studentId,
            payload.name,
            payload.avatar,
            trigger
          );
          if (cb) cb({ success: true, roomCode: payload.roomCode });
          return;
        }

        if (studentClient) {
          try { studentClient.end(true); } catch (e) {}
        }

        const targetPin = String(payload.roomCode || '').trim();
        let settled = false;

        const failTimeout = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { if (studentClient) studentClient.end(true); } catch (e) {}
            if (cb) {
              cb({
                success: false,
                message: 'Room PIN tidak ditemukan atau layar guru belum siap!'
              });
            }
          }
        }, 10000);

        studentClient = mqtt.connect(MQTT_BROKER, {
          clientId: `pa_stu_${studentId}`,
          clean: true,
          connectTimeout: 8000,
          reconnectPeriod: 3000
        });

        studentClient.on('connect', () => {
          const topics = [
            `${TOPIC_PREFIX}${targetPin}/to-all`,
            `${TOPIC_PREFIX}${targetPin}/to-student/${studentId}`
          ];
          studentClient.subscribe(topics, { qos: 1 }, (err) => {
            if (err) {
              if (!settled) {
                settled = true;
                clearTimeout(failTimeout);
                if (cb) cb({ success: false, message: 'Gagal terhubung ke server room!' });
              }
              return;
            }
            // Announce join to host
            studentClient.publish(
              `${TOPIC_PREFIX}${targetPin}/to-host`,
              JSON.stringify({
                type: 'join_room',
                studentId,
                name: payload.name,
                avatar: payload.avatar
              }),
              { qos: 1 }
            );
          });
        });

        studentClient.on('message', (topic, messageBuffer) => {
          let msg;
          try {
            msg = JSON.parse(messageBuffer.toString());
          } catch (e) {
            return;
          }
          if (!msg || !msg.type) return;

          if (msg.type === 'join_ok') {
            if (!settled) {
              settled = true;
              clearTimeout(failTimeout);
              joinedRoomCode = msg.roomCode;
              socketObj.id = studentId;
              if (cb) cb({ success: true, roomCode: msg.roomCode });
            }
          } else if (msg.type === 'new_question') {
            trigger('new_question', msg.data);
          } else if (msg.type === 'round_result') {
            trigger('round_result', msg.data);
          } else if (msg.type === 'game_over') {
            trigger('game_over', { leaderboard: msg.leaderboard });
          } else if (msg.type === 'host_disconnected') {
            trigger('host_disconnected', { message: msg.message });
          }
        });

        studentClient.on('error', () => {
          if (!settled) {
            settled = true;
            clearTimeout(failTimeout);
            if (cb) cb({ success: false, message: 'Gagal terhubung ke jaringan!' });
          }
        });
      } else if (event === 'choose_island') {
        if (isLocalBot && window.__localPeerHost) {
          window.__localPeerHost.chooseIsland(studentId, payload.island);
        } else if (studentClient && studentClient.connected && joinedRoomCode) {
          studentClient.publish(
            `${TOPIC_PREFIX}${joinedRoomCode}/to-host`,
            JSON.stringify({
              type: 'choose_island',
              studentId,
              island: payload.island
            }),
            { qos: 1 }
          );
        }
      }
    }

    return socketObj;
  };
})();
