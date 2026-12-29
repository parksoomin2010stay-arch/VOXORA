
class VoxoraAutoPitchProcessor extends AudioWorkletProcessor {

    constructor() {
        super();

        this.settings = {
            enabled: false,
            key: "C",
            scale: "major",
            amount: 100,
            speed: 50,
            humanize: 30,
            mode: "natural"
        };

        // Pitch detection
        this.detectorSize = 2048;
        this.detectorBuffer = new Float32Array(this.detectorSize);
        this.detectorWrite = 0;
        this.samplesSinceDetection = 0;

        this.detectedFrequency = 0;
        this.targetFrequency = 0;

        // Pitch correction smoothing
        this.currentRatio = 1;
        this.targetRatio = 1;

        // Granular pitch shifter
        this.bufferSize = 8192;
        this.grainSize = 2048;
        this.minDelay = 256;
        this.delayRange = this.grainSize;

        this.writeIndex = 0;
        this.phase = 0;

        this.audioBuffers = [];

        this.port.onmessage = event => {
            if (event.data?.type === "settings") {
                this.updateSettings(event.data.settings);
            }
        };
    }

    updateSettings(settings) {
        if (!settings) return;

        this.settings = {
            ...this.settings,
            ...settings
        };

        this.settings.amount = Math.max(
            0,
            Math.min(100, Number(this.settings.amount) || 0)
        );

        this.settings.speed = Math.max(
            0,
            Math.min(100, Number(this.settings.speed) || 0)
        );

        this.settings.humanize = Math.max(
            0,
            Math.min(100, Number(this.settings.humanize) || 0)
        );
    }

    getKeyOffset(key) {
        const keys = {
            C: 0,
            "C#": 1,
            Db: 1,
            D: 2,
            "D#": 3,
            Eb: 3,
            E: 4,
            F: 5,
            "F#": 6,
            Gb: 6,
            G: 7,
            "G#": 8,
            Ab: 8,
            A: 9,
            "A#": 10,
            Bb: 10,
            B: 11
        };

        return keys[key] ?? 0;
    }

    getScaleNotes(scale) {
        const scales = {
            major: [0, 2, 4, 5, 7, 9, 11],
            minor: [0, 2, 3, 5, 7, 8, 10],
            chromatic: [
                0, 1, 2, 3, 4, 5,
                6, 7, 8, 9, 10, 11
            ]
        };

        return scales[scale] || scales.major;
    }

    detectPitch() {
        const buffer = this.detectorBuffer;

        let energy = 0;

        for (let i = 0; i < buffer.length; i++) {
            energy += buffer[i] * buffer[i];
        }

        if (energy / buffer.length < 0.00001) {
            return 0;
        }

        const minFrequency = 70;
        const maxFrequency = 1000;

        const minLag = Math.floor(sampleRate / maxFrequency);
        const maxLag = Math.min(
            Math.floor(sampleRate / minFrequency),
            buffer.length / 2
        );

        let bestLag = -1;
        let bestCorrelation = 0;

        for (let lag = minLag; lag <= maxLag; lag++) {
            let correlation = 0;
            let energyA = 0;
            let energyB = 0;

            for (
                let i = 0;
                i < buffer.length - lag;
                i += 2
            ) {
                const a = buffer[i];
                const b = buffer[i + lag];

                correlation += a * b;
                energyA += a * a;
                energyB += b * b;
            }

            const normalization = Math.sqrt(
                energyA * energyB
            );

            if (normalization === 0) continue;

            correlation /= normalization;

            if (correlation > bestCorrelation) {
                bestCorrelation = correlation;
                bestLag = lag;
            }
        }

        if (bestLag < 0 || bestCorrelation < 0.65) {
            return 0;
        }

        // Parabolic interpolation
        const lag = bestLag;

        const correlationAt = offset => {
            let sum = 0;

            for (
                let i = 0;
                i < buffer.length - offset;
                i += 2
            ) {
                sum += buffer[i] * buffer[i + offset];
            }

            return sum;
        };

        const left = correlationAt(lag - 1);
        const center = correlationAt(lag);
        const right = correlationAt(lag + 1);

        const denominator =
            left - 2 * center + right;

        let correction = 0;

        if (Math.abs(denominator) > 0.000001) {
            correction =
                0.5 * (left - right) / denominator;
        }

        const refinedLag = lag + correction;

        return sampleRate / refinedLag;
    }

    findTargetFrequency(frequency) {
        if (!frequency || frequency <= 0) return 0;

        const midiNote =
            69 + 12 * Math.log2(frequency / 440);

        const keyOffset = this.getKeyOffset(
            this.settings.key
        );

        const scaleNotes = this.getScaleNotes(
            this.settings.scale
        );

        let nearestNote = Math.round(midiNote);
        let smallestDistance = Infinity;

        for (
            let note = Math.floor(midiNote) - 12;
            note <= Math.ceil(midiNote) + 12;
            note++
        ) {
            const noteInScale =
                ((note - keyOffset) % 12 + 12) % 12;

            if (!scaleNotes.includes(noteInScale)) {
                continue;
            }

            const distance = Math.abs(note - midiNote);

            if (distance < smallestDistance) {
                smallestDistance = distance;
                nearestNote = note;
            }
        }

        return 440 * Math.pow(
            2,
            (nearestNote - 69) / 12
        );
    }

    updatePitchCorrection() {
        const frequency = this.detectPitch();

        if (!frequency) return;

        const target = this.findTargetFrequency(frequency);

        if (!target) return;

        this.detectedFrequency = frequency;
        this.targetFrequency = target;

        const amount = this.settings.amount / 100;

        const correctionInSemitones =
            12 * Math.log2(target / frequency);

        const correctedSemitones =
            correctionInSemitones * amount;

        this.targetRatio = Math.pow(
            2,
            correctedSemitones / 12
        );

        this.port.postMessage({
            type: "pitch",
            frequency,
            targetFrequency: target,
            ratio: this.targetRatio
        });
    }

    createBuffer(channelCount) {
        while (this.audioBuffers.length < channelCount) {
            this.audioBuffers.push(
                new Float32Array(this.bufferSize)
            );
        }
    }

    readBuffer(buffer, delay) {
        let position =
            this.writeIndex - delay;

        while (position < 0) {
            position += this.bufferSize;
        }

        position %= this.bufferSize;

        const indexA = Math.floor(position);
        const indexB = (indexA + 1) % this.bufferSize;

        const fraction = position - indexA;

        return (
            buffer[indexA] * (1 - fraction) +
            buffer[indexB] * fraction
        );
    }

    processPitchShift(input, output, channelIndex) {
        const buffer = this.audioBuffers[channelIndex];

        const ratio = this.currentRatio;

        if (Math.abs(ratio - 1) < 0.0005) {
            return input;
        }

        const phaseA = this.phase;
        const phaseB = (this.phase + 0.5) % 1;

        const delayA =
            this.minDelay + phaseA * this.delayRange;

        const delayB =
            this.minDelay + phaseB * this.delayRange;

        const gainA =
            0.5 - 0.5 * Math.cos(2 * Math.PI * phaseA);

        const gainB = 1 - gainA;

        const sampleA = this.readBuffer(buffer, delayA);
        const sampleB = this.readBuffer(buffer, delayB);

        return (
            sampleA * gainA +
            sampleB * gainB
        );
    }

    process(inputs, outputs) {
        const input = inputs[0];
        const output = outputs[0];

        if (!input || input.length === 0) {
            return true;
        }

        const channelCount = output.length;

        this.createBuffer(channelCount);

        const frameCount = output[0].length;

        const enabled = !!this.settings.enabled;

        const speed = this.settings.speed / 100;

        const hardMode = this.settings.mode === "hard";

        const smoothing = hardMode
            ? 0.08 + speed * 0.75
            : 0.003 + speed * 0.18;

        // Analyze input for pitch detection
        for (let i = 0; i < frameCount; i++) {
            let mono = 0;

            for (let ch = 0; ch < input.length; ch++) {
                mono += input[ch][i] || 0;
            }

            mono /= input.length;

            this.detectorBuffer[this.detectorWrite] = mono;

            this.detectorWrite =
                (this.detectorWrite + 1) %
                this.detectorSize;

            this.samplesSinceDetection++;

            if (this.samplesSinceDetection >= 512) {
                this.samplesSinceDetection = 0;

                // Rotate detector buffer into chronological order
                const ordered = new Float32Array(
                    this.detectorSize
                );

                for (let j = 0; j < this.detectorSize; j++) {
                    ordered[j] =
                        this.detectorBuffer[
                            (this.detectorWrite + j) %
                            this.detectorSize
                        ];
                }

                this.detectorBuffer.set(ordered);

                this.detectorWrite = 0;

                this.updatePitchCorrection();
            }
        }

        // Prepare input ring buffers
        for (let ch = 0; ch < channelCount; ch++) {
            const sourceChannel =
                input[Math.min(ch, input.length - 1)];

            const buffer = this.audioBuffers[ch];

            for (let i = 0; i < frameCount; i++) {
                buffer[this.writeIndex] =
                    sourceChannel[i] || 0;

                this.writeIndex =
                    (this.writeIndex + 1) %
                    this.bufferSize;
            }
        }

        // Restore shared write position after all channels
        this.writeIndex =
            (this.writeIndex - frameCount +
                this.bufferSize) %
            this.bufferSize;

        for (let i = 0; i < frameCount; i++) {
            this.currentRatio +=
                (this.targetRatio - this.currentRatio) *
                smoothing;

            if (!enabled) {
                this.currentRatio +=
                    (1 - this.currentRatio) * 0.08;
            }

            for (let ch = 0; ch < channelCount; ch++) {
                const sourceChannel =
                    input[Math.min(ch, input.length - 1)];

                const buffer = this.audioBuffers[ch];

                if (!enabled) {
                    output[ch][i] =
                        sourceChannel[i] || 0;

                    continue;
                }

                const shifted = this.processPitchShift(
                    sourceChannel[i],
                    output[ch][i],
                    ch
                );

                output[ch][i] = shifted;
            }

            const difference =
                this.currentRatio - 1;

            if (Math.abs(difference) > 0.0005) {
                this.phase +=
                    (1 - this.currentRatio) /
                    this.delayRange;

                this.phase =
                    ((this.phase % 1) + 1) % 1;
            }

            this.writeIndex =
                (this.writeIndex + 1) %
                this.bufferSize;
        }

        return true;
    }
}

registerProcessor(
    "voxora-autopitch",
    VoxoraAutoPitchProcessor
);
