const input = document.querySelector('#primeCount');
const start = document.querySelector('#startBtn');
const stop = document.querySelector('#stopBtn');
const statusLine = document.querySelector('#status');
const coreCount = Math.min(8, navigator.hardwareConcurrency || 2);
const gaugeMin = 0;
let gaugeMax = 500;
let benchmark;

function drawGauge(value) {
    const canvas = document.getElementById('gauge');
    const ctx = canvas.getContext('2d');
    const centerX = canvas.width / 2;
    const centerY = canvas.height - 70;
    const radius = 150;

    // Clear canvas
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw gauge arc
    const startAngle = 0; // Right side (0 degrees)
    const endAngle = Math.PI; // Left side (180 degrees)

    // Color gradient for active arc
    const gradient = ctx.createLinearGradient(centerX - radius, centerY, centerX + radius, centerY);
    gradient.addColorStop(0, '#dc3545');
    gradient.addColorStop(0.5, '#ffc107');
    gradient.addColorStop(1, '#28a745');

    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, startAngle, endAngle, true);
    ctx.lineWidth = 20;
    ctx.strokeStyle = gradient;
    ctx.stroke();

    // Calculate needle angle (0ms = 0° (right), gaugeMax ms = 180° (left))
    // Needle moves counterclockwise from right (0ms/fast) to left (slow)
    const clampedValue = Math.min(Math.max(value, gaugeMin), gaugeMax);
    const normalizedValue = (clampedValue - gaugeMin) / (gaugeMax - gaugeMin);
    const needleAngle = -normalizedValue * Math.PI;

    // Draw needle
    const needleLength = radius - 10;
    const needleX = centerX + needleLength * Math.cos(needleAngle);
    const needleY = centerY + needleLength * Math.sin(needleAngle);

    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(needleX, needleY);
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#495057';
    ctx.lineCap = 'round';
    ctx.stroke();

    // Draw center circle
    ctx.beginPath();
    ctx.arc(centerX, centerY, 12, 0, 2 * Math.PI);
    ctx.fillStyle = '#495057';
    ctx.fill();

    // Draw labels
    ctx.fillStyle = '#495057';
    ctx.font = 'bold 16px Arial';
    ctx.textAlign = 'center';

    // Right label (0ms)
    ctx.fillText(`${gaugeMin}ms`, centerX + radius + 30, centerY + 5);

    // Left label (max ms)
    ctx.fillText(`${gaugeMax}ms`, centerX - radius - 30, centerY + 5);

    // Center value
    ctx.font = 'bold 28px Arial';
    ctx.fillStyle = '#255645';
    ctx.fillText(`${Math.round(value)}ms`, centerX, centerY + 50);
}


async function runSingleTest(target, signal) {
    // The input's lower bound is 1000, so this upper bound for the nth
    // prime is defined for every permitted value.
    const upper = Math.ceil(target * (Math.log(target) + Math.log(Math.log(target))) * 1.3);
    const span = Math.ceil(upper / coreCount);
    const workers = [];
    const started = performance.now();
    let cancel;
    const cancelled = new Promise((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
    });

    try {
        const jobs = Array.from({ length: coreCount }, (_, index) => new Promise((resolve, reject) => {
            const worker = new Worker('/primes/prime-worker.js');
            workers.push(worker);
            worker.onmessage = event => resolve(event.data);
            worker.onerror = reject;
            worker.onmessageerror = reject;
            worker.postMessage({
                start: Math.max(2, index * span + 1),
                end: Math.min((index + 1) * span, upper),
            });
        }));
        const counts = await Promise.race([Promise.all(jobs), cancelled]);
        if (counts.reduce((a, b) => a + b, 0) < target) throw new Error('Incomplete benchmark');
        return performance.now() - started;
    } finally {
        signal.removeEventListener('abort', cancel);
        workers.forEach(worker => worker.terminate());
    }
}

async function startBenchmark() {
    if (benchmark || !input.reportValidity()) return;
    benchmark = new AbortController();
    const { signal } = benchmark;
    const target = input.valueAsNumber;
    input.disabled = start.disabled = true;
    stop.style.display = 'inline-block';
    statusLine.textContent = 'Running until the average stabilizes…';
    statusLine.className = 'status running';
    stop.focus();
    for (const value of document.querySelectorAll('.stat-value')) value.textContent = '–';
    drawGauge(0);

    let stableSince = performance.now();
    let previous = 0;
    let count = 0;
    let total = 0;
    let best = Infinity;
    let worst = 0;
    try {
        while (!signal.aborted) {
            const duration = await runSingleTest(target, signal);
            count++;
            total += duration;
            best = Math.min(best, duration);
            worst = Math.max(worst, duration);
            const average = total / count;
            document.querySelector('#testCount').textContent = count;
            document.querySelector('#currentDuration').textContent = `${Math.round(duration)} ms`;
            document.querySelector('#avgDuration').textContent = `${Math.round(average)} ms`;
            document.querySelector('#bestTime').textContent = `${Math.round(best)} ms`;
            document.querySelector('#worstTime').textContent = `${Math.round(worst)} ms`;
            gaugeMax = Math.ceil(average / 100) * 100 + 100;
            drawGauge(average);
            if (count === 1 || Math.abs(average - previous) >= 1) {
                stableSince = performance.now();
                previous = average;
            } else if (performance.now() - stableSince > 5000) {
                break;
            }
        }
        statusLine.textContent = 'Benchmark complete';
        statusLine.className = 'status complete';
    } catch {
        statusLine.textContent = signal.aborted ? 'Benchmark stopped' : 'Benchmark failed. Check worker support and try again.';
        statusLine.className = signal.aborted ? 'status complete' : 'status failed';
    } finally {
        benchmark = null;
        input.disabled = start.disabled = false;
        stop.style.display = 'none';
        start.focus();
    }
}

start.addEventListener('click', startBenchmark);
stop.addEventListener('click', () => benchmark?.abort());
window.addEventListener('pagehide', () => benchmark?.abort());
drawGauge(0);
