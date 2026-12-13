// The app's start page: shown while Bagman opens, and if opening fails.
const $ = (id) => document.getElementById(id);
const d = window.bagmanDesktop;

function status(text, busy = true) {
  $("status").innerHTML = "";
  if (!text) return;
  if (busy) {
    const s = document.createElement("span");
    s.className = "spin";
    $("status").append(s);
  }
  $("status").append(document.createTextNode(text));
}

function showError(text) {
  status("");
  $("errorText").textContent = text;
  $("error").style.display = "block";
}

async function choose(fn) {
  $("choices").hidden = true;
  $("error").style.display = "none";
  status("Getting Bagman ready…");
  const r = await fn();
  if (r && r.cancelled) {
    $("choices").hidden = false;
    status("");
  } else if (r && r.error) showError(r.error);
}

d.onStatus((text) => {
  if (text.startsWith("error:")) showError(text.slice(6));
  else status(text);
});

$("fresh").onclick = () => choose(d.startFresh);
$("retry").onclick = () => choose(d.retry);
$("log").onclick = () => d.openLog();

(async () => {
  const info = await d.info();
  if (info.mode) {
    $("lead").textContent = "Opening your money…";
    status("Starting…");
    return;
  }
  $("title").textContent = "Welcome to Bagman";
  $("lead").textContent = "Bagman keeps your money data in its own database on this computer.";
  if (!info.canStartFresh) {
    $("fresh").disabled = true;
    $("freshNote").textContent = "This copy of Bagman doesn't include its own database server yet.";
  }
  $("choices").hidden = false;
})();
