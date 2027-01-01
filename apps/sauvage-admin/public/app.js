// Comportamiento mínimo de la web real (INFRA-2497).
(function () {
  function applyDesk() {
    var l = document.getElementById('lienzo');
    if (l) l.classList.toggle('desk', window.innerWidth >= 900);
  }
  applyDesk();
  window.addEventListener('resize', applyDesk);

  // Fotos: solo se piden las que entran en pantalla. Si no hay foto o falla,
  // el hueco enseña las iniciales (nunca el icono roto). Si falló de verdad
  // (502/503/403), la ficha además dice «No se ha podido cargar la foto».
  function mostrarIniciales(box) {
    if (!box || box.classList.contains('letra')) return;
    box.classList.add('letra');
    box.textContent = box.getAttribute('data-iniciales') || '?';
    box.removeAttribute('role');
  }
  function fallback(img) {
    var box = img.parentElement;
    if (!box) return;
    var base = String(img.getAttribute('data-src') || img.getAttribute('src') || '').split('?')[0];
    if (!img.dataset.reintento) {
      img.dataset.reintento = '1';
      setTimeout(function () {
        img.src = base + '?r=1';
      }, 1500);
      return;
    }
    mostrarIniciales(box);
    if (base) {
      fetch(base, { credentials: 'same-origin' }).then(function (r) {
        if (r.status >= 500 || r.status === 403) {
          var slot = box.parentElement && box.parentElement.querySelector('.aviso-foto');
          if (slot) slot.hidden = false;
        }
      }).catch(function () {});
    }
  }
  function cargarFoto(img) {
    if (!img.getAttribute('src') && img.getAttribute('data-src')) img.src = img.getAttribute('data-src');
  }
  var imgs = document.querySelectorAll('.foto img');
  imgs.forEach(function (img) {
    img.addEventListener('error', function () { fallback(img); });
    img.addEventListener('load', function () { img.parentElement && img.parentElement.classList.remove('letra'); });
  });
  if ('IntersectionObserver' in window) {
    var obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) {
          cargarFoto(e.target);
          obs.unobserve(e.target);
        }
      });
    }, { rootMargin: '0px' });
    imgs.forEach(function (img) { obs.observe(img); });
  } else {
    imgs.forEach(cargarFoto);
  }

  // Mini App de Telegram: entrar con el initData que trae la app.
  function showEntradaError(text, retry) {
    var slot = document.getElementById('entrada-error');
    if (!slot) return;
    slot.innerHTML = '';
    var box = document.createElement('div');
    box.className = 'nota roja';
    box.setAttribute('role', 'alert');
    var d = document.createElement('div');
    var b = document.createElement('b');
    b.textContent = text;
    d.appendChild(b);
    if (retry !== false) {
      var btn = document.createElement('button');
      btn.className = 'btn';
      btn.type = 'button';
      btn.textContent = 'Probar otra vez';
      btn.addEventListener('click', function () { window.location.reload(); });
      d.appendChild(btn);
    }
    box.appendChild(d);
    slot.appendChild(box);
  }
  var tg = window.Telegram && window.Telegram.WebApp;
  if (tg && tg.initData) {
    var fuera = document.getElementById('entrada-fuera');
    if (fuera) fuera.style.display = 'none';
    var slot = document.getElementById('entrada-error');
    if (slot) {
      slot.innerHTML = '';
      var p = document.createElement('p');
      p.className = 'apoyo';
      p.setAttribute('role', 'status');
      p.textContent = 'Entrando…';
      slot.appendChild(p);
    }
    fetch('/auth/miniapp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: tg.initData }),
      credentials: 'same-origin',
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { status: r.status, json: j };
        });
      })
      .then(function (x) {
        if (x.status === 200 && x.json && x.json.ok) {
          window.location.replace(x.json.redirect || '/hoy');
        } else if (x.json && x.json.error === 'not_allowed') {
          showEntradaError('No puedes entrar con esta cuenta. Si crees que es un error, habla con Luca.', false);
        } else {
          showEntradaError('No se ha podido comprobar tu cuenta. Cierra y vuelve a abrir la web desde Telegram.');
        }
      })
      .catch(function () {
        showEntradaError('No se ha podido comprobar tu cuenta. Mira si tienes internet y prueba otra vez.');
      });
  }
})();
