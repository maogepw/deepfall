// Playback of the host's speech: base64 PCM chunks arrive over the pipe and play
// through WASAPI in order; a stop flushes the queue and silences the output.
// The format is the one every synthesis provider streams: headerless s16le mono.
using System;
using System.Collections.Concurrent;
using System.Threading;
using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace Deepfall
{
    sealed class Speaker : IDisposable
    {
        BlockingCollection<byte[]> queue = new BlockingCollection<byte[]>();
        ManualResetEventSlim done = new ManualResetEventSlim();
        WasapiOut? output;
        bool started, stopped;

        public void Feed(byte[] pcm)
        {
            Log("feed len=" + pcm.Length + " stopped=" + stopped);
            if (stopped || pcm.Length == 0 || queue.IsAddingCompleted) return;
            try { queue.Add(pcm); } catch (InvalidOperationException) { return; }
            Ensure();
        }
        static void Log(string s)
        {
            try { System.IO.File.AppendAllText(System.IO.Path.Combine(System.IO.Path.GetDirectoryName(Paths.Log)!, "speaker-log.txt"), DateTime.Now.ToString("HH:mm:ss") + " " + s + "\r\n"); } catch { }
        }
        public void Finish() { if (!stopped) queue.CompleteAdding(); }
        // A new utterance after a finished one starts from a clean queue.
        public void Reset()
        {
            Stop();
            var oldQueue = queue; var oldDone = done;
            queue = new BlockingCollection<byte[]>();
            done = new ManualResetEventSlim();
            oldQueue.Dispose(); oldDone.Dispose();
            started = stopped = false;
        }
        public void Stop()
        {
            stopped = true;
            try { queue.CompleteAdding(); } catch { }
            while (queue.TryTake(out _)) { }
            done.Set();
            var o = output; output = null;
            if (o != null) { try { o.Stop(); } catch { } o.Dispose(); }
        }
        void Ensure()
        {
            if (started || stopped) return;
            started = true;
            try
            {
                output = new WasapiOut(AudioClientShareMode.Shared, false, 200);
                var en = new NAudio.CoreAudioApi.MMDeviceEnumerator();
                var def = en.GetDefaultAudioEndpoint(NAudio.CoreAudioApi.DataFlow.Render, NAudio.CoreAudioApi.Role.Multimedia);
                Log("wasapi device=" + def.FriendlyName);
                foreach (var dev in en.EnumerateAudioEndPoints(NAudio.CoreAudioApi.DataFlow.Render, NAudio.CoreAudioApi.DeviceState.Active))
                    Log("render: " + dev.FriendlyName + " def=" + (dev.ID == def.ID) + " mute=" + dev.AudioEndpointVolume.Mute + " vol=" + Math.Round(dev.AudioEndpointVolume.MasterVolumeLevelScalar * 100));
                output.Init(new QueueProvider(queue, done));
                output.Play();
            }
            catch (Exception ex) { started = false; Log("wasapi fail: " + ex.Message); }
        }
        public void Dispose() { Stop(); queue.Dispose(); done.Dispose(); }

        // Blocks until the next chunk arrives; ends when the queue is completed or stopped.
        sealed class QueueProvider : IWaveProvider
        {
            readonly BlockingCollection<byte[]> queue;
            readonly ManualResetEventSlim done;
            byte[]? current;
            int pos;
            public QueueProvider(BlockingCollection<byte[]> queue, ManualResetEventSlim done) { this.queue = queue; this.done = done; }
            public WaveFormat WaveFormat { get; } = new WaveFormat(24000, 16, 1);
            public int Read(byte[] buffer, int offset, int count)
            {
                while (current == null || pos >= current.Length)
                {
                    if (done.IsSet) return 0;
                    try { current = queue.Take(); pos = 0; }
                    catch (InvalidOperationException) { return 0; }
                }
                int n = Math.Min(count, current.Length - pos);
                Buffer.BlockCopy(current, pos, buffer, offset, n);
                pos += n;
                return n;
            }
        }
    }
}
