import {icon, notify} from './common.js';

// Local recordings use the same voices as the reader. Peaks come from the PCM audio.
const samples = [
  {
    slug:'coast', voice:'Bella', duration:20.2,
    title:'A light on the coast',
    text:'At low tide, you can walk to the lighthouse in twelve minutes. My father timed it once, on a day when the sea was still as a sheet of glass. We went back last spring, the two of us, carrying a paper bag of oranges. This time, it took nearly an hour. We stopped at every pool along the way to see what the water had left behind.',
    peaks:[0,17,16,16,23,15,16,14,12,14,7,1,21,15,15,12,15,24,19,18,16,13,13,11,8,0,21,15,18,14,11,10,15,9,11,23,11,16,15,14,7,1,17,16,16,18,24,18,7,1,16,17,17,17,21,18,15,15,16,13,7,11,3,0],
  },
  {
    slug:'train', voice:'Michael', duration:22.075,
    title:'The slow train north',
    text:'The train leaves the city at six. By seven, the windows are full of trees. I have a book open on my lap, and every few minutes I turn a page out of habit. Somewhere beyond the last station, a red fox is keeping pace with us. For three or four seconds, we are traveling together. Then the track bends, and the fox goes on without us.',
    peaks:[1,16,23,15,19,16,14,1,16,24,15,21,14,17,14,5,14,23,19,19,19,15,13,17,16,14,18,16,11,2,24,20,19,19,16,11,15,21,18,13,14,14,8,2,15,22,17,17,16,15,16,18,2,17,20,17,18,14,16,18,18,14,6,1],
  },
  {
    slug:'stars', voice:'Nicole', duration:27.825,
    title:'The shape of night',
    text:'My grandmother knew the names of only two stars. For all the others, she made up stories. There was the lantern of a fisherman who had lost his boat. There was a silver button from a giant’s coat. And just above the roof of our house, a little line of lights marked the road she took to school when she was a girl.',
    peaks:[8,24,11,24,17,19,15,11,3,1,2,21,16,6,8,18,12,6,1,0,6,15,16,3,16,11,1,10,14,10,3,1,0,9,16,16,5,15,15,8,1,0,0,16,16,18,12,12,4,1,20,22,10,6,15,19,14,12,12,1,13,13,4,0],
  },
];

export function setupSamples(list, transcript) {
  const transcriptPlay = transcript.querySelector('#transcript-play');
  let active, openSample;
  const clock = seconds => '0:' + String(Math.round(seconds)).padStart(2,'0');
  function stop() {
    if (active) active.pause();
    active = null;
  }
  for (const sample of samples) {
    const {slug, title, voice, duration, peaks} = sample;
    const card = document.createElement('article');
    card.className = 'sample';
    card.innerHTML = `
      <button class="sample-cover" type="button">
        <img alt="" width="840" height="420">
        <span class="sample-controls">
          <span class="sample-play"></span>
          <span class="sample-time" aria-hidden="true">${clock(duration)}</span>
        </span>
      </button>
      <div class="sample-caption">
        <div>
          <h3><button type="button"></button></h3>
          <span class="sample-meta">Read by ${voice} <span class="mobile-time">· ${clock(duration)}</span></span>
        </div>
        <button class="icon-button" type="button" title="Read transcript"></button>
      </div>
      <div class="sample-track" hidden>
        <span class="elapsed-time"></span>
        <svg aria-hidden="true" viewBox="0 0 320 28" preserveAspectRatio="none"></svg>
        <input type="range" min="0" value="0" step="0.1">
      </div>`;
    const cover = card.querySelector('.sample-cover');
    const play = cover.querySelector('.sample-play');
    const time = card.querySelector('.elapsed-time');
    const track = card.querySelector('.sample-track');
    const slider = track.querySelector('input');
    slider.setAttribute('aria-label', 'Seek in ' + title);
    slider.max = duration;
    const waveform = track.querySelector('svg');
    const bars = peaks.map((height,i) => {
      const bar = document.createElementNS(waveform.namespaceURI, 'path');
      const h = Math.max(1, height);
      bar.setAttribute('d', `M${5*i+2} ${14-h/2}v${h}`);
      waveform.append(bar);
      return bar;
    });
    card.querySelector('img').src = new URL(`./media/${slug}.webp`, import.meta.url);
    card.querySelector('.sample-meta').prepend(icon('headphones'));
    const read = card.querySelector('.icon-button');
    read.setAttribute('aria-label', 'Read transcript of ' + title);
    read.append(icon('page'));
    const headline = card.querySelector('h3 button');
    headline.textContent = title;
    const audio = document.createElement('audio');
    audio.preload = 'none';
    audio.src = new URL(`./media/${slug}.mp3`, import.meta.url);
    function update() {
      const playing = !audio.paused;
      cover.toggleAttribute('data-playing', playing);
      cover.setAttribute('aria-label', (playing ? 'Pause ' : 'Play ') + title + ' read by ' + voice + ', ' + clock(duration));
      play.replaceChildren(icon(playing ? 'pause' : 'play'));
      if (sample === openSample) transcriptPlay.textContent = playing ? 'Pause sample' : 'Play sample';
      track.hidden = audio.ended || (!playing && audio.currentTime === 0);
      progress();
    }
    function progress() {
      const value = audio.ended ? 0 : audio.currentTime;
      time.textContent = clock(value);
      slider.value = value;
      slider.setAttribute('aria-valuetext', clock(value) + ' of ' + clock(duration));
      for (const [index, bar] of bars.entries()) bar.classList.toggle('elapsed', index / bars.length < value / duration);
    }
    slider.oninput = () => { audio.currentTime = Number(slider.value); progress(); };
    audio.onplay = audio.onpause = audio.onended = update;
    audio.ontimeupdate = progress;
    cover.onclick = async () => {
      if (!audio.paused) return audio.pause();
      stop();
      active = audio;
      try { await audio.play(); }
      catch (error) {
        if (error.name !== 'AbortError') notify('Couldn’t play this sample. Check your connection and try again.');
        update();
      }
    };
    headline.onclick = read.onclick = () => {
      openSample = sample;
      transcript.querySelector('h2').textContent = title;
      transcript.querySelector('p').textContent = sample.text;
      transcriptPlay.onclick = cover.onclick;
      update();
      transcript.showModal();
    };
    update();
    list.append(card);
  }
  window.addEventListener('pagehide', stop);
  return stop;
}
