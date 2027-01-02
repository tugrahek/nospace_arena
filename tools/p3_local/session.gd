extends Node
## Composition root; normal autoloads and production origins remain untouched.
const Account = preload("res://scripts/autoload/AccountService.gd")
const Api = preload("res://scripts/monetization/backend_api_client.gd")
const Identity = preload("account_backend.gd")
const Transport = preload("transport.gd")
var identity: Identity = Identity.new()
var account: Node
var api: Api
var certificate: X509Certificate
var certificate_path: String = ""

func _ready() -> void:
	certificate = X509Certificate.new()
	if certificate_path.is_empty(): certificate_path = get_script().resource_path.get_base_dir() + "/local-ca.crt"
	if certificate.load(certificate_path) != OK:
		push_error("P3 local certificate missing")
		return
	account = Account.new()
	account.configure_backend(identity)
	add_child(account)
	api = Api.new()
	api.configure(account, _transport, Api.MOCK_ORIGIN)
	add_child(api)

func _transport() -> Node:
	var transport: Transport = Transport.new()
	transport.certificate = certificate
	return transport

## AccountService supplies the real generation/cancellation fences on account switches.
func switch_account(selected: String) -> void:
	if selected not in ["alpha", "beta"]: return
	account.sign_out()
	identity.selected = selected
	account.sign_in()
