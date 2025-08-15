// server.js
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// 포트 설정
const PORT = process.env.PORT || 3000;

// 미들웨어 설정
app.use(cors());
app.use(express.json());
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

// uploads 폴더 생성 (없으면)
if (!fs.existsSync('uploads')) {
    fs.mkdirSync('uploads');
}

// 서버 시작 시 기존 파일들 로드
function loadExistingFiles() {
    try {
        const files = fs.readdirSync('uploads');
        const musicFiles = files.filter(file => 
            file.toLowerCase().endsWith('.mp3') && file.includes('_')
        );
        
        musicFiles.forEach(filename => {
            // 파일명에서 정보 추출: "timestamp_originalname.mp3"
            const parts = filename.split('_');
            if (parts.length >= 2) {
                const timestamp = parts[0];
                const originalName = parts.slice(1).join('_');
                const nameWithoutExt = originalName.replace('.mp3', '');
                
                // 파일 통계 정보
                const filePath = path.join('uploads', filename);
                const stats = fs.statSync(filePath);
                
                const song = {
                    id: parseInt(timestamp) || Date.now(),
                    name: nameWithoutExt,
                    filename: filename,
                    uploader: '이전 사용자', // 업로더 정보는 복원 불가
                    uploadTime: stats.birthtime,
                    url: `/uploads/${filename}`
                };
                
                playlist.push(song);
            }
        });
        
        // 업로드 시간순으로 정렬
        playlist.sort((a, b) => new Date(a.uploadTime) - new Date(b.uploadTime));
        
        console.log(`📀 기존 파일 ${playlist.length}개를 불러왔습니다.`);
    } catch (error) {
        console.error('기존 파일 로드 중 오류:', error);
    }
}

// 파일 업로드 설정 (multer)
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, 'uploads/');
    },
    filename: function (req, file, cb) {
        // 한글 파일명 처리를 위해 Buffer 사용
        const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
        const uniqueName = Date.now() + '_' + originalName;
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage: storage,
    fileFilter: function (req, file, cb) {
        // MP3 파일만 허용
        if (file.mimetype === 'audio/mp3' || file.mimetype === 'audio/mpeg') {
            cb(null, true);
        } else {
            cb(new Error('MP3 파일만 업로드 가능합니다!'));
        }
    },
    limits: {
        fileSize: 10 * 1024 * 1024 // 10MB 제한
    }
});

// 전역 변수들
let connectedUsers = new Map(); // 접속한 사용자들
let currentSong = null; // 현재 재생 중인 곡
let isPlaying = false;
let currentTime = 0;
let songStartTime = null; // 곡이 시작된 실제 시간
let lastUpdateTime = Date.now();
let playlist = []; // 공유 플레이리스트

// 현재 재생 시간 계산 함수
function getCurrentPlayTime() {
    if (!isPlaying || !songStartTime) return currentTime;
    
    const now = Date.now();
    const elapsed = (now - songStartTime) / 1000; // 초 단위
    return currentTime + elapsed;
}

// API 라우트들

// 메인 페이지
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// 플레이리스트 조회
app.get('/api/playlist', (req, res) => {
    res.json({
        success: true,
        playlist: playlist,
        currentSong: currentSong,
        isPlaying: isPlaying,
        currentTime: currentTime
    });
});

// 음원 업로드
app.post('/api/upload', upload.single('musicFile'), (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: '파일이 업로드되지 않았습니다.'
            });
        }

        const { uploader } = req.body;
        
        // 한글 파일명 올바르게 처리
        const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
        
        // 새로운 곡 정보
        const newSong = {
            id: Date.now(),
            name: originalName.replace('.mp3', ''),
            filename: req.file.filename,
            uploader: uploader || '익명',
            uploadTime: new Date(),
            url: `/uploads/${req.file.filename}`
        };

        // 플레이리스트에 추가
        playlist.push(newSong);

        // 모든 클라이언트에게 새 곡 알림
        io.emit('songAdded', newSong);

        res.json({
            success: true,
            message: '업로드 성공!',
            song: newSong
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: '업로드 중 오류가 발생했습니다.',
            error: error.message
        });
    }
});

// 곡 삭제
app.delete('/api/song/:id', (req, res) => {
    const songId = parseInt(req.params.id);
    const songIndex = playlist.findIndex(song => song.id === songId);
    
    if (songIndex === -1) {
        return res.status(404).json({
            success: false,
            message: '곡을 찾을 수 없습니다.'
        });
    }

    const song = playlist[songIndex];
    
    // 파일 삭제
    const filePath = path.join(__dirname, 'uploads', song.filename);
    if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
    }

    // 플레이리스트에서 제거
    playlist.splice(songIndex, 1);

    // 모든 클라이언트에게 알림
    io.emit('songRemoved', songId);

    res.json({
        success: true,
        message: '곡이 삭제되었습니다.'
    });
});

// WebSocket 연결 처리
io.on('connection', (socket) => {
    console.log('새 사용자 연결:', socket.id);

    // 사용자 로그인
    socket.on('login', (username) => {
        connectedUsers.set(socket.id, username);
        
        // 현재 상태 전송 (정확한 재생 시간 포함)
        socket.emit('currentState', {
            playlist: playlist,
            currentSong: currentSong,
            isPlaying: isPlaying,
            currentTime: getCurrentPlayTime(),
            users: Array.from(connectedUsers.values())
        });

        // 다른 사용자들에게 새 사용자 알림
        socket.broadcast.emit('userJoined', username);
        
        // 모든 접속자에게 사용자 목록 업데이트
        io.emit('userListUpdate', Array.from(connectedUsers.values()));
        
        console.log(`${username}님이 로그인했습니다.`);
    });

    // 곡 재생/일시정지
    socket.on('togglePlay', (data) => {
        currentTime = data.currentTime;
        isPlaying = data.isPlaying;
        
        if (isPlaying) {
            songStartTime = Date.now();
        } else {
            songStartTime = null;
        }
        
        lastUpdateTime = Date.now();
        
        // 모든 클라이언트에 동기화
        socket.broadcast.emit('playStateChanged', {
            isPlaying: isPlaying,
            currentTime: currentTime
        });
    });

    // 곡 변경
    socket.on('changeSong', (data) => {
        currentSong = data.song;
        isPlaying = false;
        currentTime = 0;
        songStartTime = null;
        lastUpdateTime = Date.now();
        
        // 모든 클라이언트에 동기화
        io.emit('songChanged', {
            song: currentSong,
            isPlaying: isPlaying,
            currentTime: currentTime
        });
    });

    // 재생 위치 동기화
    socket.on('seek', (data) => {
        currentTime = data.currentTime;
        
        if (isPlaying) {
            songStartTime = Date.now();
        }
        
        lastUpdateTime = Date.now();
        socket.broadcast.emit('seeked', { currentTime: currentTime });
    });

    // 재생 시간 업데이트 (새로고침 대비)
    socket.on('updateTime', (data) => {
        if (isPlaying) {
            currentTime = data.currentTime;
            songStartTime = Date.now();
            lastUpdateTime = Date.now();
        }
    });

    // 연결 해제
    socket.on('disconnect', () => {
        const username = connectedUsers.get(socket.id);
        if (username) {
            connectedUsers.delete(socket.id);
            
            // 다른 사용자들에게 알림
            socket.broadcast.emit('userLeft', username);
            io.emit('userListUpdate', Array.from(connectedUsers.values()));
            
            console.log(`${username}님이 나갔습니다.`);
        }
    });
});

// 서버 시작
server.listen(PORT, () => {
    console.log(`🎵 음원 공유 서버가 포트 ${PORT}에서 실행 중입니다!`);
    console.log(`http://localhost:${PORT} 에서 접속하세요.`);
    
    // 기존 파일들 로드
    loadExistingFiles();
});

// 에러 핸들링
process.on('uncaughtException', (error) => {
    console.error('예상치 못한 오류:', error);
});

process.on('unhandledRejection', (error) => {
    console.error('처리되지 않은 Promise 거부:', error);
});