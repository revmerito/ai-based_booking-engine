/* Sends <form data-send-to="..."> to the StayBooker API, which emails the team.
   Thanks the visitor only once the email went out; otherwise shows the address. */
document.querySelectorAll('form[data-send-to]').forEach(function (form) {
    form.addEventListener('submit', async function (event) {
        event.preventDefault();
        var status = form.querySelector('.form-status');
        var button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        status.textContent = 'Sending...';
        try {
            var response = await fetch('https://api.staybooker.ai/api/v1/contact/' + form.dataset.sendTo, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(Object.fromEntries(new FormData(form)))
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            form.reset();
            status.textContent = form.dataset.done;
        } catch (error) {
            status.textContent = 'We could not send this. Please email us at ' + form.dataset.email + '.';
        }
        button.disabled = false;
    });
});
