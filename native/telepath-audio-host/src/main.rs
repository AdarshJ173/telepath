//! Telepath native microphone host.
//!
//! Why this exists: Gecko (Firefox/Zen) only *starts* getUserMedia in a visible document, and Zen ignores
//! tabs.hide(), so a pure-extension mic always flashes a tab or window. This tiny process captures the OS
//! default input directly (PipeWire/Pulse/ALSA via cpal), so there is no tab, window or browser prompt.
//!
//! Protocol: WebExtensions Native Messaging (u32 little-endian length + UTF-8 JSON) on stdin/stdout.
//!   in : {"cmd":"start"} | {"cmd":"stop"} | {"cmd":"ping"}
//!   out: {"type":"state",...} | {"type":"speech","speaking":bool} | {"type":"utterance","audio":<b64 wav>,"ms":u32}
//!        {"type":"log","msg":..} | {"type":"error","message":..} | {"type":"pong"}
//! Nothing but protocol frames is ever written to stdout (diagnostics go to stderr / "log" frames).

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Deserialize;
use serde_json::json;
use std::io::{self, Read, Write};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

const TARGET_RATE: u32 = 16_000;      // what STT receives
const PROC_RATE: u32 = 48_000;        // RNNoise works on 10 ms frames at 48 kHz
const FRAME: usize = nnnoiseless::FRAME_SIZE; // 480 samples = 10 ms
const FRAME_MS: usize = 10;
const PREROLL_MS: usize = 300;
const HANGOVER_MS: usize = 700;
const START_MS: usize = 120;
const MIN_VOICED_MS: usize = 250;
const P_START: f32 = 0.6;   // RNNoise voice probability to count a frame as speech
const P_KEEP: f32 = 0.3;    // below this (for HANGOVER_MS) the utterance ends
const MAX_MS: usize = 20_000; // 20 s → ~640 KB WAV → ~850 KB base64 (< 1 MB native message limit)

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum In {
    Start,
    Stop,
    Ping,
}

type Out = Arc<Mutex<io::Stdout>>;

fn send(out: &Out, v: serde_json::Value) {
    let bytes = v.to_string().into_bytes();
    if let Ok(mut o) = out.lock() {
        let _ = o.write_all(&(bytes.len() as u32).to_le_bytes());
        let _ = o.write_all(&bytes);
        let _ = o.flush();
    }
}

fn read_msg() -> Option<In> {
    let mut len = [0u8; 4];
    io::stdin().read_exact(&mut len).ok()?;
    let n = u32::from_le_bytes(len) as usize;
    if n == 0 || n > 1 << 20 {
        return None;
    }
    let mut body = vec![0u8; n];
    io::stdin().read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok().or(Some(In::Ping))
}

/// Mono 16 kHz samples (f32) arriving from the capture callback, already resampled.
enum Audio {
    Samples(Vec<f32>),
    Reset,
}

/// Speech detection on RNNoise output: every 10 ms frame is denoised (like a browser's noiseSuppression)
/// and gets a voice probability from the network. Speech starts after START_MS of mostly-voiced frames,
/// ends after HANGOVER_MS of non-voice, keeps a pre-roll so the first syllable isn't clipped, and drops
/// blips with under MIN_VOICED_MS of voice. Energy alone isn't used, so fans/hum/traffic never trigger it
/// and quiet raw mics (no browser AGC) still work.
fn vad_worker(rx: Receiver<Audio>, out: Out) {
    let mut den = nnnoiseless::DenoiseState::new();
    let mut pending: Vec<f32> = Vec::with_capacity(FRAME * 4);
    let mut inbuf = vec![0f32; FRAME];
    let mut outbuf = vec![0f32; FRAME];
    let mut pre: std::collections::VecDeque<Vec<f32>> = Default::default(); // denoised, 16 kHz
    let pre_max = PREROLL_MS / FRAME_MS;
    let mut window: std::collections::VecDeque<bool> = Default::default(); // last START_MS of voiced flags
    let start_n = START_MS / FRAME_MS;
    let mut speaking = false;
    let (mut rec, mut voiced, mut quiet, mut total): (Vec<f32>, usize, usize, usize) = (Vec::new(), 0, 0, 0);
    // stats for the debug log
    let (mut st_frames, mut st_pmax, mut st_rms_max, mut st_last) = (0usize, 0f32, 0f32, std::time::Instant::now());

    while let Ok(msg) = rx.recv() {
        let samples = match msg {
            Audio::Reset => {
                pending.clear(); pre.clear(); window.clear(); speaking = false; rec.clear();
                den = nnnoiseless::DenoiseState::new();
                continue;
            }
            Audio::Samples(s) => s,
        };
        pending.extend_from_slice(&samples);
        while pending.len() >= FRAME {
            for (i, x) in pending.drain(..FRAME).enumerate() { inbuf[i] = x * 32767.0; } // RNNoise wants i16 scale
            let p = den.process_frame(&mut outbuf, &inbuf);
            // denoised 48 kHz → 16 kHz by averaging each 3 samples (low-pass + decimate)
            let f16: Vec<f32> = outbuf.chunks_exact(3).map(|c| (c[0] + c[1] + c[2]) / (3.0 * 32767.0)).collect();
            let rms = (f16.iter().map(|x| x * x).sum::<f32>() / f16.len() as f32).sqrt();
            let is_voice = p >= P_START && rms > 0.002;

            st_frames += 1; st_pmax = st_pmax.max(p); st_rms_max = st_rms_max.max(rms);
            if st_last.elapsed().as_secs() >= 5 {
                send(&out, json!({"type": "log", "msg": format!("audio ok: {} frames in 5s, max voice-prob {:.2}, max level {:.3}{}", st_frames, st_pmax, st_rms_max, if st_frames == 0 { " (NO AUDIO ARRIVING)" } else { "" })}));
                st_frames = 0; st_pmax = 0.0; st_rms_max = 0.0; st_last = std::time::Instant::now();
            }

            if !speaking {
                pre.push_back(f16);
                if pre.len() > pre_max { pre.pop_front(); }
                window.push_back(is_voice);
                if window.len() > start_n { window.pop_front(); }
                // ≥ 2/3 of the last START_MS voiced → speech started
                if window.len() == start_n && window.iter().filter(|v| **v).count() * 3 >= start_n * 2 {
                    speaking = true;
                    rec = pre.iter().flatten().copied().collect();
                    voiced = window.iter().filter(|v| **v).count() * FRAME_MS;
                    quiet = 0; total = pre.len() * FRAME_MS;
                    window.clear();
                    send(&out, json!({"type": "speech", "speaking": true}));
                }
                continue;
            }
            rec.extend_from_slice(&f16);
            total += FRAME_MS;
            if p >= P_KEEP { quiet = 0; if is_voice { voiced += FRAME_MS; } } else { quiet += FRAME_MS; }
            if quiet >= HANGOVER_MS || total >= MAX_MS {
                speaking = false; pre.clear();
                send(&out, json!({"type": "speech", "speaking": false}));
                if voiced >= MIN_VOICED_MS {
                    // trim most of the trailing silence (keep 150 ms) to save upload + STT time
                    let keep = rec.len().saturating_sub((quiet.saturating_sub(150)) * TARGET_RATE as usize / 1000);
                    rec.truncate(keep.max(1));
                    let wav = wav16k(&rec);
                    send(&out, json!({"type": "utterance", "audio": B64.encode(wav), "ms": total}));
                } else {
                    send(&out, json!({"type": "log", "msg": format!("dropped blip: {voiced}ms voiced")}));
                }
                rec.clear();
            }
        }
    }
}

fn wav16k(pcm: &[f32]) -> Vec<u8> {
    let peak = pcm.iter().fold(0f32, |m, x| m.max(x.abs()));
    let gain = if peak > 0.0 && peak < 0.5 { 0.9 / peak } else { 1.0 }; // normalise quiet speakers
    let n = pcm.len() as u32 * 2;
    let mut w = Vec::with_capacity(44 + n as usize);
    w.extend_from_slice(b"RIFF"); w.extend_from_slice(&(36 + n).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt "); w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes()); w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&TARGET_RATE.to_le_bytes()); w.extend_from_slice(&(TARGET_RATE * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes()); w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data"); w.extend_from_slice(&n.to_le_bytes());
    for &s in pcm {
        let v = (s * gain).clamp(-1.0, 1.0);
        w.extend_from_slice(&((v * i16::MAX as f32) as i16).to_le_bytes());
    }
    w
}

/// Builds the capture stream on the default input device. Down-mixes to mono and resamples to 16 kHz
/// with a box-filter average (proper anti-aliasing; naive decimation garbles speech).
fn open_stream(tx: Sender<Audio>, out: Out) -> Result<(cpal::Stream, String, u32), String> {
    let host = cpal::default_host();
    let dev = host.default_input_device().ok_or("no default input device")?;
    let name = dev.name().unwrap_or_else(|_| "default".into());
    // Prefer capturing at 48 kHz (no resampling at all); otherwise use the device default and resample.
    let cfg = dev.supported_input_configs().ok()
        .and_then(|mut it| it.find(|c| c.min_sample_rate().0 <= PROC_RATE && c.max_sample_rate().0 >= PROC_RATE
            && matches!(c.sample_format(), cpal::SampleFormat::F32 | cpal::SampleFormat::I16)))
        .map(|c| c.with_sample_rate(cpal::SampleRate(PROC_RATE)))
        .map_or_else(|| dev.default_input_config().map_err(|e| e.to_string()), Ok)?;
    let rate = cfg.sample_rate().0;
    let ch = cfg.channels() as usize;
    // Linear-interpolating resampler to 48 kHz (identity when the device already runs at 48 kHz).
    let step = rate as f64 / PROC_RATE as f64;
    let mut t = 0f64; let mut prev = 0f32;
    let mut push = move |mono: f32, buf: &mut Vec<f32>| {
        if step == 1.0 { buf.push(mono); return; }
        while t <= 1.0 { buf.push(prev + (mono - prev) * t as f32); t += step; }
        t -= 1.0; prev = mono;
    };
    let err_out = out.clone();
    let err_fn = move |e: cpal::StreamError| send(&err_out, json!({"type": "error", "message": format!("stream: {e}")}));
    let scfg: cpal::StreamConfig = cfg.clone().into();
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => dev.build_input_stream(&scfg, move |d: &[f32], _| {
            let mut buf = Vec::with_capacity(d.len() / ch / 2 + 2);
            for fr in d.chunks(ch) { push(fr.iter().sum::<f32>() / ch as f32, &mut buf); }
            let _ = tx.send(Audio::Samples(buf));
        }, err_fn, None),
        cpal::SampleFormat::I16 => dev.build_input_stream(&scfg, move |d: &[i16], _| {
            let mut buf = Vec::with_capacity(d.len() / ch / 2 + 2);
            for fr in d.chunks(ch) { push(fr.iter().map(|&s| s as f32 / 32768.0).sum::<f32>() / ch as f32, &mut buf); }
            let _ = tx.send(Audio::Samples(buf));
        }, err_fn, None),
        cpal::SampleFormat::U16 => dev.build_input_stream(&scfg, move |d: &[u16], _| {
            let mut buf = Vec::with_capacity(d.len() / ch / 2 + 2);
            for fr in d.chunks(ch) { push(fr.iter().map(|&s| (s as f32 - 32768.0) / 32768.0).sum::<f32>() / ch as f32, &mut buf); }
            let _ = tx.send(Audio::Samples(buf));
        }, err_fn, None),
        f => return Err(format!("unsupported sample format {f:?}")),
    }.map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    Ok((stream, name, rate))
}

/// Test mode: `telepath-audio-host --file speech.wav` pushes a 16-bit PCM WAV (any rate/channels) through
/// the exact resampler + VAD used for the live mic, then exits.
fn run_file(path: &str, tx: Sender<Audio>) {
    let d = std::fs::read(path).expect("read wav");
    let ch = u16::from_le_bytes([d[22], d[23]]) as usize;
    let rate = u32::from_le_bytes([d[24], d[25], d[26], d[27]]) as f64;
    let data = d.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
    let step = rate / PROC_RATE as f64;
    let (mut t, mut prev, mut buf) = (0f64, 0f32, Vec::new());
    for fr in d[data..].chunks_exact(2 * ch) {
        let mono = fr.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).sum::<f32>() / ch as f32;
        while t <= 1.0 { buf.push(prev + (mono - prev) * t as f32); t += step; }
        t -= 1.0; prev = mono;
    }
    buf.extend(std::iter::repeat(0.0).take(PROC_RATE as usize)); // 1 s of trailing silence ends the utterance
    for c in buf.chunks(480) { let _ = tx.send(Audio::Samples(c.to_vec())); }
}

fn main() {
    let out: Out = Arc::new(Mutex::new(io::stdout()));
    let (tx, rx) = mpsc::channel::<Audio>();
    let worker = { let out = out.clone(); thread::spawn(move || vad_worker(rx, out)) };
    let args: Vec<String> = std::env::args().collect();
    if args.len() > 2 && args[1] == "--file" {
        run_file(&args[2], tx);
        let _ = worker.join();
        return;
    }
    send(&out, json!({"type": "ready", "version": env!("CARGO_PKG_VERSION")}));

    // The stream is created on "start" and dropped on "stop", so the OS mic indicator is off while idle.
    let mut stream: Option<cpal::Stream> = None;
    while let Some(msg) = read_msg() {
        match msg {
            In::Ping => send(&out, json!({"type": "pong"})),
            In::Start => {
                if stream.is_none() {
                    let _ = tx.send(Audio::Reset);
                    match open_stream(tx.clone(), out.clone()) {
                        Ok((s, name, rate)) => {
                            stream = Some(s);
                            send(&out, json!({"type": "state", "listening": true, "device": name, "rate": rate}));
                        }
                        Err(e) => send(&out, json!({"type": "error", "message": e})),
                    }
                } else {
                    send(&out, json!({"type": "state", "listening": true}));
                }
            }
            In::Stop => {
                stream = None;
                let _ = tx.send(Audio::Reset);
                send(&out, json!({"type": "state", "listening": false}));
            }
        }
    }
    // stdin closed: the browser disconnected. Exit cleanly.
}
