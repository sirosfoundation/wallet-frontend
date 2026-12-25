/**
 * OIDFlowWebSocketTransport Tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CompactEncrypt, importJWK } from 'jose';
import type { JWK } from 'jose';
import { TrustStatus } from '@sirosfoundation/authzen-client';
import { OIDFlowWebSocketTransport } from '../transports/OIDFlowWebSocketTransport';
import type { SignHandlerRequest } from '../transports/OIDFlowWebSocketTransport';
import { logger } from '@/logger';
import {
	MockWebSocket,
	installMockWebSocket,
	sockets,
} from './helpers/mockWebSocket';

let restoreWebSocket: () => void;

beforeEach(() => {
	restoreWebSocket = installMockWebSocket();
});

afterEach(() => {
	restoreWebSocket();
	vi.restoreAllMocks();
});

const ISSUED = 'eyJhbGciOiJFUzI1NiJ9.issued.credential~disclosure~';
const SECRET = 'cd'.repeat(16);

describe('OIDFlowWebSocketTransport', () => {
	const wsUrl = 'wss://test.example.com/api/v2/wallet';
	const authToken = 'test-auth-token';

	describe('Connection Lifecycle', () => {
		it('should connect successfully', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);

			await transport.connect();

			expect(transport.isConnected()).toBe(true);
			expect(sockets).toHaveLength(1);
			expect(sockets[0].url).toContain(wsUrl);
			// Auth token is now sent as the first message, not in URL
			const authMessage = JSON.parse(sockets[0].sentMessages[0]);
			expect(authMessage.type).toBe('handshake');
			expect(authMessage.app_token).toBe(authToken);
		});

		it('should handle connection errors', async () => {
			// Set the mock to fail connections
			MockWebSocket.shouldFail = true;

			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await expect(transport.connect()).rejects.toThrow(
				'WebSocket connection failed',
			);
		});

		it('should disconnect cleanly', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			expect(transport.isConnected()).toBe(true);

			await transport.disconnect();

			expect(transport.isConnected()).toBe(false);
		});

		it('should return existing connection promise if already connecting', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);

			// Start two connections simultaneously
			const promise1 = transport.connect();
			const promise2 = transport.connect();

			await Promise.all([promise1, promise2]);

			// Should only create one WebSocket
			expect(sockets).toHaveLength(1);
		});

		it('should return immediately if already connected', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			// Second connect should not create new WebSocket
			await transport.connect();

			expect(sockets).toHaveLength(1);
		});
	});

	describe('OID4VCI Flow', () => {
		it('should send flow_start message with credential_offer_uri', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const credentialOfferUri =
				'openid-credential-offer://?credential_offer=...';

			// Start flow and prepare response
			const flowPromise = transport.startOID4VCIFlow({ credentialOfferUri });

			// Wait for message to be sent (index 1 because index 0 is auth message)
			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(sockets[0].sentMessages[1]);
			expect(sentMessage.type).toBe('flow_start');
			expect(sentMessage.protocol).toBe('oid4vci');
			expect(sentMessage.credential_offer_uri).toBe(credentialOfferUri);
			expect(sentMessage.flow_id).toBeDefined();

			// Simulate server response
			sockets[0].simulateMessage({
				flow_id: sentMessage.flow_id,
				type: 'flow_complete',
				payload: { issuer_metadata: { issuer: 'https://issuer.example.com' } },
			});

			const result = await flowPromise;
			expect(result.success).toBe(true);
			expect(result.issuerMetadata).toEqual({
				issuer: 'https://issuer.example.com',
			});
		});

		it('should handle authorization code exchange', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const flowPromise = transport.startOID4VCIFlow({
				authorizationCode: 'auth-code-123',
				codeVerifier: 'verifier-abc',
				state: 'state-xyz',
				authorizationResponseIssuer: 'https://as.example.com',
			});

			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(sockets[0].sentMessages[1]);
			expect(sentMessage.type).toBe('flow_action');
			expect(sentMessage.action).toBe('authorization_complete');
			expect(sentMessage.payload.code).toBe('auth-code-123');
			expect(sentMessage.payload.code_verifier).toBe('verifier-abc');
			expect(sentMessage.payload.state).toBe('state-xyz');
			expect(sentMessage.payload.iss).toBe('https://as.example.com');

			// Respond with credential
			sockets[0].simulateMessage({
				flow_id: sentMessage.flow_id,
				type: 'flow_complete',
				credential: 'eyJ...',
			});

			const result = await flowPromise;
			expect(result.success).toBe(true);
		});

		it('should resume a same-tab redirect with state, iss and authorization_context', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const flowPromise = transport.startOID4VCIFlow({
				credentialOffer: '{"credential_issuer":"https://issuer.example.com"}',
				authorizationCode: 'auth-code-123',
				codeVerifier: 'verifier-abc',
				state: 'state-xyz',
				authorizationResponseIssuer: 'https://as.example.com',
				authorizationContext: 'signed.context.jwt',
				redirectUri: 'https://wallet.example.com/cb',
			});

			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(sockets[0].sentMessages[1]);
			expect(sentMessage.type).toBe('flow_start');
			expect(sentMessage.auth_code).toBe('auth-code-123');
			expect(sentMessage.state).toBe('state-xyz');
			expect(sentMessage.iss).toBe('https://as.example.com');
			expect(sentMessage.authorization_context).toBe('signed.context.jwt');

			sockets[0].simulateMessage({
				flow_id: sentMessage.flow_id,
				type: 'flow_complete',
				credential: 'eyJ...',
			});

			const result = await flowPromise;
			expect(result.success).toBe(true);
		});

		it('should omit iss on resume when the callback had none', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const flowPromise = transport.startOID4VCIFlow({
				credentialOffer: '{"credential_issuer":"https://issuer.example.com"}',
				authorizationCode: 'auth-code-123',
				state: 'state-xyz',
				authorizationContext: 'signed.context.jwt',
			});

			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(sockets[0].sentMessages[1]);
			expect(sentMessage).not.toHaveProperty('iss');

			sockets[0].simulateMessage({
				flow_id: sentMessage.flow_id,
				type: 'flow_complete',
				credential: 'eyJ...',
			});
			await flowPromise;
		});

		it('should handle error responses by returning success: false', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const flowPromise = transport.startOID4VCIFlow({
				credentialOfferUri: 'openid-credential-offer://?...',
			});

			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(sockets[0].sentMessages[1]);

			// Simulate error response
			sockets[0].simulateMessage({
				flow_id: sentMessage.flow_id,
				type: 'error',
				error: { code: 'INVALID_OFFER', message: 'Invalid credential offer' },
			});

			// The implementation returns success: false with error details
			const result = await flowPromise;
			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('INVALID_OFFER');
			expect(result.error?.message).toBe('Invalid credential offer');
		});

		it('should reject invalid params', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			// Empty params should throw
			await expect(transport.startOID4VCIFlow({})).rejects.toThrow(
				'Invalid OID4VCI flow params',
			);
		});

		it('should handle deferred credential issuance with transaction_id', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();
			const mockWs = sockets[0];

			const credentialOfferUri =
				'openid-credential-offer://?credential_offer=...';

			// Start flow
			const flowPromise = transport.startOID4VCIFlow({ credentialOfferUri });

			await vi.waitFor(() => {
				expect(mockWs.sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(mockWs.sentMessages[1]);
			expect(sentMessage.type).toBe('flow_start');

			// Simulate deferred issuance response with transactionId
			mockWs.simulateMessage({
				flow_id: sentMessage.flow_id,
				type: 'flow_complete',
				transactionId: 'txn-deferred-123',
				// No credential yet - deferred
			});

			const result = await flowPromise;
			expect(result.success).toBe(true);
			expect(result.transactionId).toBe('txn-deferred-123');
			expect(result.credential).toBeUndefined();
		});
	});

	describe('Error Events', () => {
		it('cannot reconnect a disposed transport after an abnormal close', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();
			sockets[0].close(1006);
			await transport.disconnect();
			await expect(transport.connect()).rejects.toThrow('WebSocket disconnected');
			expect(sockets).toHaveLength(1);
		});

		it('should allow unsubscribing from error events', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const errorCallback = vi.fn();
			const unsubscribe = transport.onError(errorCallback);

			unsubscribe();

			expect(errorCallback).not.toHaveBeenCalled();
		});
	});

	describe('Request Timeout', () => {
		it('should reject requests when not connected', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);

			// Don't connect - try to start flow
			await expect(
				transport.startOID4VCIFlow({ credentialOfferUri: 'test://...' }),
			).rejects.toThrow('WebSocket not connected');
		});

		it('should reject pending requests on disconnect', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			// Start a flow but don't respond
			const flowPromise = transport.startOID4VCIFlow({
				credentialOfferUri: 'test://...',
			});

			// Wait for message to be sent
			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(0);
			});

			// Disconnect while request is pending
			await transport.disconnect();

			await expect(flowPromise).rejects.toThrow('WebSocket disconnected');
		});
	});

	describe('Sign Request/Response', () => {
		it('should handle sign_request for generate_proof action', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			// Verify we have the mock instance
			expect(sockets.length).toBe(1);
			const mockWs = sockets[0];

			// Register a sign handler
			const signHandler = vi
				.fn()
				.mockResolvedValue({ proofJwt: 'eyJ...proof...' });
			transport.onSignRequest(signHandler);

			// Simulate a sign_request from server
			mockWs.simulateMessage({
				flow_id: 'test-flow-id',
				message_id: 'msg-123',
				type: 'sign_request',
				action: 'generate_proof',
				params: {
					audience: 'https://issuer.example.com',
					nonce: 'nonce-456',
					proof_type: 'jwt',
				},
			});

			// Wait for the handler to be called
			await vi.waitFor(() => {
				expect(signHandler).toHaveBeenCalled();
			});

			// Verify the handler received correct parameters
			expect(signHandler).toHaveBeenCalledWith({
				flowId: 'test-flow-id',
				messageId: 'msg-123',
				action: 'generate_proof',
				params: {
					audience: 'https://issuer.example.com',
					nonce: 'nonce-456',
					proofType: 'jwt',
					issuer: undefined,
					proofTypesSupported: undefined,
					count: undefined,
				},
			});

			// Wait a bit for async processing to complete
			await new Promise((resolve) => setTimeout(resolve, 100));

			// Wait for sign_response to be sent
			await vi.waitFor(() => {
				expect(mockWs.sentMessages.length).toBeGreaterThan(0);
			});

			// Verify sign_response was sent
			const signResponseMsg = mockWs.sentMessages.find(
				(m) => JSON.parse(m).type === 'sign_response',
			);
			expect(signResponseMsg).toBeDefined();
			const parsed = JSON.parse(signResponseMsg!);
			expect(parsed.flow_id).toBe('test-flow-id');
			expect(parsed.message_id).toBe('msg-123');
			expect(parsed.proof_jwt).toBe('eyJ...proof...');
		});

		it('refuses presentation signing before reaching the issuance signer', async () => {
			const { transport, ws, signResponses } = await setup();
			const signer = vi.fn();
			transport.onSignRequest(signer);
			ws.simulateMessage({ type: 'sign_request', action: 'sign_presentation', flow_id: 'f', message_id: 's' });
			expect(signResponses()[0]).toMatchObject({ message_id: 's', error_code: 'SIGN_REFUSED' });
			expect(signer).not.toHaveBeenCalled();
		});

		it('parses sign_client_auth params and serializes dpop_key_id/dpop_proof', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();
			const mockWs = sockets[0];

			const signHandler = vi
				.fn()
				.mockResolvedValue({
					dpopKeyId: 'key-1',
					dpopProof: 'eyJ...dpop...',
					clientAttestation: 'wia.jwt',
					clientAttestationPoP: 'pop.jwt',
				});
			transport.onSignRequest(signHandler);

			mockWs.simulateMessage({
				flow_id: 'flow-ca',
				message_id: 'msg-ca',
				type: 'sign_request',
				action: 'sign_client_auth',
				params: {
					audience: 'https://as.example.com',
					issuer: 'https://wallet.example.com/cb',
					htm: 'POST',
					htu: 'https://as.example.com/token',
					dpop_nonce: 'nonce-xyz',
					ath: 'token-hash',
				},
			});

			await vi.waitFor(() => {
				expect(signHandler).toHaveBeenCalled();
			});

			// snake_case wire params mapped to camelCase for the handler.
			expect(signHandler).toHaveBeenCalledWith(
				expect.objectContaining({
					flowId: 'flow-ca',
					messageId: 'msg-ca',
					action: 'sign_client_auth',
					params: expect.objectContaining({
						audience: 'https://as.example.com',
						issuer: 'https://wallet.example.com/cb',
						htm: 'POST',
						htu: 'https://as.example.com/token',
						dpopNonce: 'nonce-xyz',
						ath: 'token-hash',
					}),
				}),
			);

			await new Promise((resolve) => setTimeout(resolve, 100));
			await vi.waitFor(() => {
				expect(mockWs.sentMessages.length).toBeGreaterThan(0);
			});

			const signResponseMsg = mockWs.sentMessages.find(
				(m) => JSON.parse(m).type === 'sign_response',
			);
			const parsed = JSON.parse(signResponseMsg!);
			expect(parsed.dpop_key_id).toBe('key-1');
			expect(parsed.dpop_proof).toBe('eyJ...dpop...');
			expect(parsed.client_attestation).toBe('wia.jwt');
			expect(parsed.client_attestation_pop).toBe('pop.jwt');
		});

		it('should handle multiple sign handlers', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const handler1 = vi.fn().mockResolvedValue({ proofJwt: 'proof1' });
			const handler2 = vi.fn().mockResolvedValue({ proofJwt: 'proof2' });

			transport.onSignRequest(handler1);
			transport.onSignRequest(handler2);

			// Simulate a sign_request
			sockets[0].simulateMessage({
				flowId: 'flow-1',
				message_id: 'msg-1',
				type: 'sign_request',
				action: 'generate_proof',
				params: { audience: 'aud', nonce: 'n' },
			});

			// Wait for handlers to be called
			await vi.waitFor(() => {
				expect(handler1).toHaveBeenCalled();
			});

			// First registered handler should be used
			expect(handler1).toHaveBeenCalled();
		});

		it('should unregister sign handler', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const signHandler = vi.fn().mockResolvedValue({ proofJwt: 'jwt' });
			const unsubscribe = transport.onSignRequest(signHandler);

			// Unsubscribe
			unsubscribe();

			// Simulate a sign_request
			sockets[0].simulateMessage({
				flowId: 'flow-1',
				message_id: 'msg-1',
				type: 'sign_request',
				action: 'generate_proof',
				params: { audience: 'aud', nonce: 'n' },
			});

			// Give time for potential async handling
			await new Promise((resolve) => setTimeout(resolve, 50));

			// Handler should not be called after unsubscribe
			expect(signHandler).not.toHaveBeenCalled();
		});

		it('should send error in sign_response when handler fails', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();
			const mockWs = sockets[0];

			// Register a handler that rejects
			const signHandler = vi
				.fn()
				.mockRejectedValue(new Error('Keystore unavailable'));
			transport.onSignRequest(signHandler);

			// Simulate a sign_request
			mockWs.simulateMessage({
				flowId: 'flow-1',
				message_id: 'msg-1',
				type: 'sign_request',
				action: 'generate_proof',
				params: { audience: 'aud', nonce: 'n' },
			});

			// Wait a bit for async processing to complete
			await new Promise((resolve) => setTimeout(resolve, 100));

			// Wait for error sign_response
			await vi.waitFor(() => {
				expect(mockWs.sentMessages.length).toBeGreaterThan(0);
			});

			const signResponseMsg = mockWs.sentMessages.find(
				(m) => JSON.parse(m).type === 'sign_response',
			);
			expect(signResponseMsg).toBeDefined();
			const parsed = JSON.parse(signResponseMsg!);
			expect(parsed.error).toBeDefined();
			expect(parsed.error).toContain('Keystore unavailable');
		});
	});

	describe('Match Request/Response', () => {
		it('refuses matching on the issuance socket', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();
			const mockWs = sockets[0];

			// Simulate a match_request
			mockWs.simulateMessage({
				flowId: 'flow-1',
				message_id: 'msg-1',
				type: 'match_request',
				dcql_query: { credentials: [] },
			});

			// Wait for error match_response
			await vi.waitFor(() => {
				const matchResponseMsg = mockWs.sentMessages.find(
					(m) => JSON.parse(m).type === 'match_response',
				);
				expect(matchResponseMsg).toBeDefined();
			});

			const matchResponseMsg = mockWs.sentMessages.find(
				(m) => JSON.parse(m).type === 'match_response',
			);
			const parsed = JSON.parse(matchResponseMsg!);
			expect(parsed.error).toBeDefined();
			expect(parsed.error).toContain('Credential matching unsupported');
		});
	});

	describe('Cancellation', () => {
		const RELEASED = 'The flow was released locally';

		it('answers an error for a pending signature when the engine ends the flow', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();
			const ws = sockets[0];
			const signed = deferred<{ dpopProof: string }>();
			const handler = vi.fn(() => signed.promise);
			transport.onSignRequest(handler);
			const { flowPromise, flowId } = await startedFlow(
				ws,
				transport.startOID4VCIFlow({
					credentialOfferUri: 'openid-credential-offer://?x',
				}),
			);

			ws.simulateMessage({
				type: 'sign_request',
				flow_id: flowId,
				message_id: 'm-sign',
				action: 'sign_client_auth',
				params: { audience: 'v', nonce: 'n' },
			});
			await vi.waitFor(() => expect(handler).toHaveBeenCalled());
			ws.simulateMessage({
				type: 'flow_error',
				flow_id: flowId,
				error: { code: 'X', message: 'ended' },
			});
			await expect(flowPromise).resolves.toMatchObject({ success: false });
			signed.resolve({ dpopProof: 'late.proof' });

			const answer = () =>
				sent(ws).find(
					(m) => m.type === 'sign_response' && m.message_id === 'm-sign',
				);
			await vi.waitFor(() => expect(answer()).toBeDefined());
			expect(answer()!.error).toBe(RELEASED);
			expect(JSON.stringify(answer())).not.toContain('late.proof');
		});

		it('answers "not trusted" for a trust evaluation still running at the release', async () => {
			const trusted = deferred<{ trusted: boolean; status: TrustStatus }>();
			const evaluateIssuerTrust = vi.fn(() => trusted.promise);
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken, 'default', evaluateIssuerTrust);
			await transport.connect();
			const ws = sockets[0];
			const { flowPromise, flowId } = await startedFlow(
				ws,
				transport.startOID4VCIFlow({
					credentialOfferUri: 'openid-credential-offer://?x',
				}),
			);

			ws.simulateMessage({
				type: 'flow_progress',
				flow_id: flowId,
				step: 'evaluating_trust',
				payload: {
					trust_evaluation_required: true,
					request: {
						subject_id: 'https://issuer.example.com',
						subject_type: 'credential_issuer',
					},
				},
			});
			await vi.waitFor(() => expect(evaluateIssuerTrust).toHaveBeenCalled());
			transport.releaseFlow();
			await expect(flowPromise).rejects.toThrow(RELEASED);
			trusted.resolve({ trusted: true, status: TrustStatus.TRUSTED });

			const answer = () => sent(ws).find((m) => m.action === 'trust_result');
			await vi.waitFor(() => expect(answer()).toBeDefined());
			expect(answer()!.payload).toEqual({ trusted: false, reason: RELEASED });
		});

	});

	describe('Credential Notification', () => {
		it('should send credential_notification with correct shape', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			transport.sendCredentialNotification(
				'flow-123',
				'notif-abc',
				'credential_accepted',
			);

			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			const sentMessage = JSON.parse(sockets[0].sentMessages[1]);
			expect(sentMessage).toEqual({
				type: 'credential_notification',
				flow_id: 'flow-123',
				notification_id: 'notif-abc',
				event: 'credential_accepted',
			});
		});

		it('should be a no-op when not connected', () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			// Not connected — should not throw
			expect(() => {
				transport.sendCredentialNotification(
					'flow-123',
					'notif-abc',
					'credential_accepted',
				);
			}).not.toThrow();
		});

		it('should catch and log errors when send throws', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const mockWs = sockets[0];
			// Force send() to throw
			vi.spyOn(mockWs, 'send').mockImplementation(() => {
				throw new Error('WebSocket send failed');
			});

			const errorSpy = vi.spyOn(logger, 'error');

			// Should not propagate the error
			expect(() => {
				transport.sendCredentialNotification(
					'flow-123',
					'notif-abc',
					'credential_accepted',
				);
			}).not.toThrow();
			expect(errorSpy).toHaveBeenCalledWith(
				'Failed to send credential notification:',
				expect.any(Error),
			);
			errorSpy.mockRestore();
		});

		it('should handle notification_ack without an unknown-flow warning', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const warnSpy = vi.spyOn(logger, 'warn');

			sockets[0].simulateMessage({
				type: 'notification_ack',
				flow_id: 'flow-123',
				notification_id: 'notif-abc',
				status: 'forwarded',
			});

			expect(warnSpy).not.toHaveBeenCalled();
			warnSpy.mockRestore();
		});

		it('should include notificationId in mapped credentials', async () => {
			const transport = new OIDFlowWebSocketTransport(wsUrl, authToken);
			await transport.connect();

			const flowPromise = transport.startOID4VCIFlow({
				credentialOfferUri: 'https://issuer.example.com/offer/123',
			});

			await vi.waitFor(() => {
				expect(sockets[0].sentMessages.length).toBeGreaterThan(1);
			});

			sockets[0].simulateMessage({
				type: 'flow_complete',
				flow_id: JSON.parse(sockets[0].sentMessages[1]).flow_id,
				credentials: [
					{
						format: 'vc+sd-jwt',
						credential: 'eyJ...',
						notification_id: 'notif-xyz',
					},
					{ format: 'vc+sd-jwt', credential: 'eyK...' },
				],
			});

			const result = await flowPromise;
			expect(result.success).toBe(true);
			expect(result.credentials).toHaveLength(2);
			expect(result.credentials![0].notificationId).toBe('notif-xyz');
			expect(result.credentials![1].notificationId).toBeUndefined();
			expect(result.flowId).toBeDefined();
		});
	});
});

describe('generate_proof with credential_response_encryption', () => {
	it('returns the public response-encryption JWK next to the proofs', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));

		const response = await generateProof(ws, signResponses, 'f1', 'm1');

		expect(response.proofs).toEqual([{ proof_type: 'jwt', jwt: 'proof.jwt' }]);
		expect(response.credential_response_encryption_jwk).toMatchObject({
			kty: 'EC',
			crv: 'P-256',
			use: 'enc',
			alg: 'ECDH-ES+A256KW',
		});
		expect(response.credential_response_encryption_jwk).not.toHaveProperty('d');
		expect(
			Object.keys(response.credential_response_encryption_jwk as object).sort(),
		).toEqual(['alg', 'crv', 'kty', 'use', 'x', 'y']);
	});

	it('sends no JWK when the engine asked for none', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));

		const response = await generateProof(ws, signResponses, 'f1', 'm1', null);

		expect(response).not.toHaveProperty('credential_response_encryption_jwk');
	});

	it('is key-only without proof types: the JWK, no proofs, and no sign handler involved', async () => {
		const { transport, ws, signResponses } = await setup();
		const handler = vi
			.fn()
			.mockResolvedValue({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] });
		transport.onSignRequest(handler);

		for (const proofTypes of [null, {}]) {
			const response = await generateProof(
				ws,
				signResponses,
				'f1',
				`m-${proofTypes === null ? 'none' : 'empty'}`,
				undefined,
				proofTypes,
			);

			expect(response.credential_response_encryption_jwk).toMatchObject({
				kty: 'EC',
				use: 'enc',
			});
			expect(response).not.toHaveProperty('proofs');
			expect(response).not.toHaveProperty('error');
		}
		expect(handler).not.toHaveBeenCalled();
	});

	it('answers an error, with no proofs, when encryption is required and not possible', async () => {
		const { transport, ws, signResponses } = await setup();
		const handler = vi
			.fn()
			.mockResolvedValue({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] });
		transport.onSignRequest(handler);

		const response = await generateProof(ws, signResponses, 'f1', 'm1', {
			alg: 'RSA-OAEP',
			enc: 'A256GCM',
			required: true,
		});

		expect(response.error).toBeTruthy();
		expect(response).not.toHaveProperty('proofs');
		expect(response).not.toHaveProperty('credential_response_encryption_jwk');
	});

	it('a failing older request does not remove the key a newer request generated meanwhile', async () => {
		const { transport, ws, signResponses } = await setup();
		let failOlder!: (reason: Error) => void;
		transport.onSignRequest((request) =>
			request.messageId === 'm-older'
				? new Promise((_resolve, reject) => {
						failOlder = reject;
					})
				: Promise.resolve({
						proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
					}),
		);
		const proofTypes = {
			jwt: { proof_signing_alg_values_supported: ['ES256'] },
		};
		const encryption = { alg: 'ECDH-ES+A256KW', enc: 'A128GCM' };
		const send = (messageId: string) =>
			ws.simulateMessage({
				type: 'sign_request',
				flow_id: 'f1',
				message_id: messageId,
				action: 'generate_proof',
				params: {
					audience: 'https://issuer.example.com',
					proof_types_supported: proofTypes,
					credential_response_encryption: encryption,
				},
			});

		send('m-older');
		await vi.waitFor(() => expect(failOlder).toBeTypeOf('function'));
		send('m-newer');
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm-newer')).toBe(
				true,
			),
		);
		const newer = signResponses().find((r) => r.message_id === 'm-newer')!;

		failOlder(new Error('no wscd'));
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm-older')).toBe(
				true,
			),
		);
		expect(signResponses().find((r) => r.message_id === 'm-older')!.error).toBe(
			'no wscd',
		);

		const decrypted = await requestDecryption(
			ws,
			signResponses,
			'f1',
			'm-decrypt',
			newer.credential_response_encryption_jwk as JWK,
		);
		expect(decrypted.credential_count).toBe(1);
	});

	it('does not advertise a superseded key when an older request’s handler succeeds after a newer request replaced it', async () => {
		const { transport, ws, signResponses } = await setup();
		let succeedOlder!: (value: {
			proofs: Array<{ proof_type: 'jwt'; jwt: string }>;
		}) => void;
		transport.onSignRequest((request) =>
			request.messageId === 'm-older'
				? new Promise((resolve) => {
						succeedOlder = resolve;
					})
				: Promise.resolve({
						proofs: [{ proof_type: 'jwt', jwt: 'newer.proof' }],
					}),
		);
		const send = (messageId: string) =>
			ws.simulateMessage({
				type: 'sign_request',
				flow_id: 'f1',
				message_id: messageId,
				action: 'generate_proof',
				params: {
					audience: 'https://issuer.example.com',
					proof_types_supported: {
						jwt: { proof_signing_alg_values_supported: ['ES256'] },
					},
					credential_response_encryption: {
						alg: 'ECDH-ES+A256KW',
						enc: 'A128GCM',
					},
				},
			});

		send('m-older');
		await vi.waitFor(() => expect(succeedOlder).toBeTypeOf('function'));
		send('m-newer');
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm-newer')).toBe(
				true,
			),
		);
		const newer = signResponses().find((r) => r.message_id === 'm-newer')!;

		succeedOlder({ proofs: [{ proof_type: 'jwt', jwt: 'older.proof' }] });
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm-older')).toBe(
				true,
			),
		);
		const older = signResponses().find((r) => r.message_id === 'm-older')!;

		expect(older.error).toBe(
			'The response encryption key was superseded by a newer request',
		);
		expect(older).not.toHaveProperty('credential_response_encryption_jwk');
		expect(older).not.toHaveProperty('proofs');
		expect(JSON.stringify(older)).not.toContain('older.proof');

		// The newer request's key is untouched and still decrypts.
		const decrypted = await requestDecryption(
			ws,
			signResponses,
			'f1',
			'm-decrypt',
			newer.credential_response_encryption_jwk as JWK,
		);
		expect(decrypted.credential_count).toBe(1);
	});

	it('drops the new key when the sign handlers fail', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => {
			throw new Error('no wscd');
		});

		const response = await generateProof(ws, signResponses, 'f1', 'm1');
		expect(response.error).toBe('no wscd');
		expect(response).not.toHaveProperty('credential_response_encryption_jwk');

		// A decrypt for that flow now has no key to use.
		ws.simulateMessage({
			type: 'sign_request',
			flow_id: 'f1',
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe: 'a.b.c.d.e' },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);
		expect(signResponses().find((r) => r.message_id === 'm2')!.error).toBe(
			'No response encryption key for this flow',
		);
	});
});

describe('decrypt_credential_response', () => {
	async function issuance() {
		const ctx = await setup();
		ctx.transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const proof = await generateProof(ctx.ws, ctx.signResponses, 'f1', 'm1');
		const jwk = proof.credential_response_encryption_jwk as JWK;
		return { ...ctx, jwk };
	}

	async function decrypt(
		ws: MockWebSocket,
		signResponses: () => Array<Record<string, unknown>>,
		messageId: string,
		jwe: string,
		deferred = false,
	) {
		ws.simulateMessage({
			type: 'sign_request',
			flow_id: 'f1',
			message_id: messageId,
			action: 'decrypt_credential_response',
			params: { jwe, deferred },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === messageId)).toBe(
				true,
			),
		);
		return signResponses().find((r) => r.message_id === messageId)!;
	}

	it('answers only credential_count, never the credential, the notification_id or a metadata value', async () => {
		const { ws, signResponses, jwk } = await issuance();
		const jwe = await issuerEncrypt(jwk, 'ECDH-ES+A256KW', 'A128GCM', {
			credentials: [{ credential: ISSUED }, { credential: 'second' }],
			notification_id: 'n-1',
			credential_metadata: { 'org.example.extension': { ns: SECRET } },
		});

		const response = await decrypt(ws, signResponses, 'm2', jwe);

		expect(response.credential_count).toBe(2);
		expect(response).not.toHaveProperty('transaction_id');
		expect(response).not.toHaveProperty('interval');
		expect(response).not.toHaveProperty('error');
		const wire = JSON.stringify(response);
		expect(wire).not.toContain(ISSUED);
		expect(wire).not.toContain(SECRET);
		expect(wire).not.toContain('n-1');
	});

	it('answers only transaction_id and interval for a deferred answer, and again on every poll', async () => {
		const { ws, signResponses, jwk } = await issuance();
		const pending = (interval: number) =>
			issuerEncrypt(jwk, 'ECDH-ES+A256KW', 'A128GCM', {
				transaction_id: 'tx-1',
				interval,
			});

		const first = await decrypt(ws, signResponses, 'm2', await pending(5));
		const second = await decrypt(
			ws,
			signResponses,
			'm3',
			await pending(10),
			true,
		);
		const done = await decrypt(
			ws,
			signResponses,
			'm4',
			await issuerEncrypt(jwk, 'ECDH-ES+A256KW', 'A128GCM', {
				credentials: [{ credential: ISSUED }],
			}),
			true,
		);

		expect([first.transaction_id, first.interval]).toEqual(['tx-1', 5]);
		expect([second.transaction_id, second.interval]).toEqual(['tx-1', 10]);
		expect(first).not.toHaveProperty('credential_count');
		expect(done.credential_count).toBe(1);
		expect(done).not.toHaveProperty('transaction_id');
	});

	it('answers an error for a missing jwe', async () => {
		const { ws, signResponses } = await issuance();

		ws.simulateMessage({
			type: 'sign_request',
			flow_id: 'f1',
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: {},
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);

		expect(signResponses().find((r) => r.message_id === 'm2')!.error).toBe(
			'Missing jwe',
		);
	});

	it('never reaches the sign handlers', async () => {
		const { transport, ws, signResponses, jwk } = await issuance();
		const handler = vi.fn().mockResolvedValue({});
		transport.onSignRequest(handler);
		handler.mockClear();

		await decrypt(
			ws,
			signResponses,
			'm2',
			await issuerEncrypt(jwk, 'ECDH-ES+A256KW', 'A128GCM', {
				credentials: [{ credential: ISSUED }],
			}),
		);

		expect(handler).not.toHaveBeenCalled();
	});
});

describe('flow_complete of an encrypted issuance', () => {
	async function completedIssuance(
		engineCredentials: Array<Record<string, unknown>>,
		issuerBody: unknown,
		complete: Record<string, unknown> = { credential_response_encrypted: true },
	) {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));

		const { flowPromise, flowId } = await startIssuance(ws, transport);

		const proof = await generateProof(ws, signResponses, flowId, 'm1');
		const jwe = await issuerEncrypt(
			proof.credential_response_encryption_jwk as JWK,
			'ECDH-ES+A256KW',
			'A128GCM',
			issuerBody,
		);
		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: engineCredentials,
			...complete,
		});
		return { flowPromise, ws, signResponses, flowId };
	}

	it('fills each engine entry from the decrypted credentials, in order', async () => {
		const { flowPromise } = await completedIssuance(
			[
				{ format: 'dc+sd-jwt', vct: 'urn:a' },
				{ format: 'dc+sd-jwt', vct: 'urn:b' },
			],
			{
				credentials: [{ credential: 'first' }, { credential: 'second' }],
				notification_id: 'n-1',
				credential_metadata: { 'org.example.extension': { ns: SECRET } },
			},
		);

		const result = await flowPromise;

		expect(result.success).toBe(true);
		expect(result.credentials).toEqual([
			{
				format: 'dc+sd-jwt',
				vct: 'urn:a',
				credential: 'first',
				notificationId: 'n-1',
				credentialMetadata: { 'org.example.extension': { ns: SECRET } },
			},
			{
				format: 'dc+sd-jwt',
				vct: 'urn:b',
				credential: 'second',
				notificationId: 'n-1',
				credentialMetadata: { 'org.example.extension': { ns: SECRET } },
			},
		]);
		expect(result.credentialMetadata).toEqual({
			'org.example.extension': { ns: SECRET },
		});
	});

	it('is an error when the entry count does not match the decrypted credentials', async () => {
		const { flowPromise } = await completedIssuance(
			[{ format: 'dc+sd-jwt' }, { format: 'dc+sd-jwt' }],
			{ credentials: [{ credential: 'only-one' }] },
		);

		const result = await flowPromise;

		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('CREDENTIAL_DECRYPTION_FAILED');
		expect(result.credentials).toBeUndefined();
	});

	it('is an error when nothing was decrypted for the flow', async () => {
		const { transport, ws } = await setup();
		const { flowPromise, flowId } = await startIssuance(ws, transport);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt' }],
			credential_response_encrypted: true,
		});

		const result = await flowPromise;
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('CREDENTIAL_DECRYPTION_FAILED');
	});

	it('leaves a plain completion untouched', async () => {
		const { transport, ws } = await setup();
		const { flowPromise, flowId } = await startIssuance(ws, transport);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt', credential: 'plain.credential' }],
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentials).toEqual([
			{ format: 'dc+sd-jwt', credential: 'plain.credential' },
		]);
	});

	it('forgets the key once the flow has completed', async () => {
		const { ws, signResponses, flowId, flowPromise } = await completedIssuance(
			[{ format: 'dc+sd-jwt' }],
			{ credentials: [{ credential: 'x' }] },
		);
		await flowPromise;

		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm3',
			action: 'decrypt_credential_response',
			params: { jwe: 'a.b.c.d.e' },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm3')).toBe(true),
		);
		expect(signResponses().find((r) => r.message_id === 'm3')!.error).toBe(
			'No response encryption key for this flow',
		);
	});

	it('forgets the key when the socket closes', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		await generateProof(ws, signResponses, 'f1', 'm1');

		ws.close();
		await transport.connect();
		const ws2 = sockets[1];
		const responses2 = () =>
			ws2.sentMessages
				.map((m) => JSON.parse(m))
				.filter((m) => m.type === 'sign_response');
		ws2.simulateMessage({
			type: 'sign_request',
			flow_id: 'f1',
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe: 'a.b.c.d.e' },
		});
		await vi.waitFor(() => expect(responses2()).toHaveLength(1));
		expect(responses2()[0].error).toBe(
			'No response encryption key for this flow',
		);
	});
});

describe('flow_complete of a multi-configuration issuance', () => {
	it('fills each configuration’s results from its own decrypted response', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await issueEncrypted(ws, signResponses, flowId, 'pid', {
			credentials: [{ credential: 'pid-1' }, { credential: 'pid-2' }],
			notification_id: 'n-pid',
			credential_metadata: { display: [{ name: 'PID' }] },
		});
		await issueEncrypted(ws, signResponses, flowId, 'mdl', {
			credentials: [{ credential: 'mdl-1' }],
			notification_id: 'n-mdl',
		});

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [
				{ format: 'dc+sd-jwt', credential_configuration_id: 'pid', credential_response_encrypted: true },
				{ format: 'dc+sd-jwt', credential_configuration_id: 'pid', credential_response_encrypted: true },
				{ format: 'mso_mdoc', credential_configuration_id: 'mdl', credential_response_encrypted: true },
			],
			credential_response_encrypted: true,
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentials?.map((c) => [c.credentialConfigurationId, c.credential, c.notificationId])).toEqual([
			['pid', 'pid-1', 'n-pid'],
			['pid', 'pid-2', 'n-pid'],
			['mdl', 'mdl-1', 'n-mdl'],
		]);
		expect(result.credentials?.[0].credentialMetadata).toEqual({ display: [{ name: 'PID' }] });
		expect(result.credentials?.[2].credentialMetadata).toBeUndefined();
		expect(result.credentialMetadata).toBeUndefined();
		expect(result.failures).toBeUndefined();
	});

	it('keeps a plain configuration that was offered no key next to an encrypted one', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await issueEncrypted(ws, signResponses, flowId, 'pid', { credentials: [{ credential: 'pid-1' }] });

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [
				{ format: 'dc+sd-jwt', credential_configuration_id: 'pid', credential_response_encrypted: true },
				{
					format: 'mso_mdoc',
					credential_configuration_id: 'mdl',
					credential: 'mdl-plain',
					credential_metadata: { display: [{ name: 'mDL' }], 'org.example.extension': {} },
				},
			],
			credential_response_encrypted: true,
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentials?.map((c) => c.credential)).toEqual(['pid-1', 'mdl-plain']);
		expect(result.credentials?.[1].credentialMetadata).toEqual({ display: [{ name: 'mDL' }] });
	});

	it('drops only a configuration it cannot match, reporting it next to the engine’s failures', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await issueEncrypted(ws, signResponses, flowId, 'pid', { credentials: [{ credential: 'pid-1' }] });
		await issueEncrypted(ws, signResponses, flowId, 'mdl', { credentials: [{ credential: 'mdl-1' }] });

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [
				{ format: 'dc+sd-jwt', credential_configuration_id: 'pid', credential_response_encrypted: true },
				{ format: 'mso_mdoc', credential_configuration_id: 'mdl', credential_response_encrypted: true },
				{ format: 'mso_mdoc', credential_configuration_id: 'mdl', credential_response_encrypted: true },
			],
			failures: [{ credential_configuration_id: 'eucc', error: 'issuer refused' }],
			credential_response_encrypted: true,
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentials?.map((c) => c.credential)).toEqual(['pid-1']);
		expect(result.failures).toEqual([
			{ credentialConfigurationId: 'eucc', error: 'issuer refused' },
			{
				credentialConfigurationId: 'mdl',
				error: 'The issued credentials could not be matched to the decrypted response',
			},
		]);
	});

	it('refuses the plaintext of a configuration that was offered a key, keeping the rest', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await issueEncrypted(ws, signResponses, flowId, 'pid', { credentials: [{ credential: 'pid-1' }] });
		await generateProof(ws, signResponses, flowId, 'mdl-proof', undefined, undefined, {
			credential_configuration_id: 'mdl',
		});

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [
				{ format: 'dc+sd-jwt', credential_configuration_id: 'pid', credential_response_encrypted: true },
				{ format: 'mso_mdoc', credential_configuration_id: 'mdl', credential: 'mdl-plain' },
			],
			credential_response_encrypted: true,
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentials?.map((c) => c.credential)).toEqual(['pid-1']);
		expect(result.failures?.map((f) => f.credentialConfigurationId)).toEqual(['mdl']);
		expect(JSON.stringify(result)).not.toContain('mdl-plain');
	});

	it('is an error when no configuration can be kept', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await issueEncrypted(ws, signResponses, flowId, 'pid', { credentials: [{ credential: 'pid-1' }] });

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [
				{ format: 'mso_mdoc', credential_configuration_id: 'mdl', credential_response_encrypted: true },
			],
			credential_response_encrypted: true,
		});

		const result = await flowPromise;
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('CREDENTIAL_DECRYPTION_FAILED');
		expect(result.credentials).toBeUndefined();
	});

	it('refuses to decrypt a JWE for another configuration than the key was made for', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }));
		const { flowId } = await startIssuance(ws, transport);
		const proof = await generateProof(ws, signResponses, flowId, 'pid-proof', undefined, undefined, {
			credential_configuration_id: 'pid',
		});

		const answer = await requestDecryption(
			ws,
			signResponses,
			flowId,
			'mdl-decrypt',
			proof.credential_response_encryption_jwk as JWK,
			undefined,
			{ credential_configuration_id: 'mdl' },
		);

		expect(answer.error).toBe('The response encryption key belongs to another credential configuration');
		expect(answer).not.toHaveProperty('credential_count');
	});
});

describe('the engine’s user_selects credential selection', () => {
	it('answers with every configuration the engine listed', async () => {
		const { transport, ws } = await setup();
		const { flowId } = await startIssuance(ws, transport);

		ws.simulateMessage({
			type: 'flow_progress',
			flow_id: flowId,
			step: 'awaiting_selection',
			payload: {
				available_credentials: [
					{ id: 'pid', format: 'dc+sd-jwt' },
					{ id: 'mdl', format: 'mso_mdoc' },
				],
			},
		});

		await vi.waitFor(() => expect(selectionAnswers(ws)).toHaveLength(1));
		expect(selectionAnswers(ws)[0]).toMatchObject({
			flow_id: flowId,
			payload: { credential_configuration_ids: ['pid', 'mdl'] },
		});
	});

	it('answers an ask that lists nothing with an empty selection, which the engine refuses', async () => {
		const { transport, ws } = await setup();
		const { flowId } = await startIssuance(ws, transport);

		ws.simulateMessage({
			type: 'flow_progress',
			flow_id: flowId,
			step: 'awaiting_selection',
			payload: { available_credentials: [{ format: 'dc+sd-jwt' }] },
		});

		await vi.waitFor(() => expect(selectionAnswers(ws)).toHaveLength(1));
		expect(selectionAnswers(ws)[0].payload).toEqual({ credential_configuration_ids: [] });
	});
});

describe('response-level credential_metadata in flow_complete', () => {
	async function complete(frame: Record<string, unknown>) {
		const { transport, ws } = await setup();
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		ws.simulateMessage({ type: 'flow_complete', flow_id: flowId, ...frame });
		return flowPromise;
	}

	const plainCredentials = [
		{ format: 'dc+sd-jwt', credential: 'plain.credential' },
	];

	it('accepts only display and claims from a plain frame, and drops every extension member', async () => {
		const result = await complete({
			credentials: plainCredentials,
			credential_metadata: {
				display: [{ name: 'PID' }],
				claims: [{ path: ['a'] }],
				'org.example.extension': { ns: SECRET },
				DISPLAY: [{ name: 'wrong case' }],
				other: 1,
			},
		});

		expect(result.success).toBe(true);
		expect(result.credentialMetadata).toEqual({
			display: [{ name: 'PID' }],
			claims: [{ path: ['a'] }],
		});
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it('gives a plain frame with only extension members no metadata at all', async () => {
		const result = await complete({
			credentials: plainCredentials,
			credential_metadata: { 'org.example.extension': { ns: SECRET } },
		});

		expect(result.credentialMetadata).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it.each([
		['a string', 'display'],
		['an array', ['display']],
		['a number', 7],
		['null', null],
	])('ignores a credential_metadata that is %s', async (_label, bad) => {
		const result = await complete({
			credentials: plainCredentials,
			credential_metadata: bad,
		});

		expect(result.success).toBe(true);
		expect(result.credentialMetadata).toBeUndefined();
	});

	it('uses only the locally decrypted object for an encrypted response, ignoring the frame', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		const proof = await generateProof(ws, signResponses, flowId, 'm1');
		const jwe = await issuerEncrypt(
			proof.credential_response_encryption_jwk as JWK,
			'ECDH-ES+A256KW',
			'A128GCM',
			{
				credentials: [{ credential: ISSUED }],
				credential_metadata: {
					'org.example.extension': { ns: SECRET },
					display: [{ name: 'decrypted' }],
				},
			},
		);
		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt' }],
			credential_response_encrypted: true,
			credential_metadata: {
				display: [{ name: 'frame' }],
				'org.siros.secret_seed': { ns: 'ef'.repeat(16) },
			},
		});

		const result = await flowPromise;
		expect(result.credentialMetadata).toEqual({
			'org.example.extension': { ns: SECRET },
			display: [{ name: 'decrypted' }],
		});
		expect(JSON.stringify(result)).not.toContain('ef'.repeat(16));
	});

	it('uses no metadata for an encrypted response whose decrypted body had none, ignoring the frame', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		const proof = await generateProof(ws, signResponses, flowId, 'm1');
		const jwe = await issuerEncrypt(
			proof.credential_response_encryption_jwk as JWK,
			'ECDH-ES+A256KW',
			'A128GCM',
			{ credentials: [{ credential: ISSUED }] },
		);
		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt' }],
			credential_response_encrypted: true,
			credential_metadata: { display: [{ name: 'frame' }] },
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentialMetadata).toBeUndefined();
	});
});

describe('credential_metadata from every message that resolves an issuance flow', () => {
	it('filters a progress message too: an extension in an authorization_required frame never reaches the result', async () => {
		const { transport, ws } = await setup();
		const { flowPromise, flowId } = await startIssuance(ws, transport);

		ws.simulateMessage({
			type: 'progress',
			flow_id: flowId,
			step: 'authorization_required',
			payload: { authorization_url: 'https://issuer.example.com/authorize' },
			credential_metadata: {
				display: [{ name: 'PID' }],
				'org.example.extension': { ns: SECRET },
			},
		});

		const result = await flowPromise;
		expect(result.authorizationUrl).toBe(
			'https://issuer.example.com/authorize',
		);
		expect(result.credentialMetadata).toEqual({ display: [{ name: 'PID' }] });
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it('does not let a frame member impersonate the decrypted side channel', async () => {
		const { transport, ws } = await setup();
		const { flowPromise, flowId } = await startIssuance(ws, transport);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt', credential: 'plain.credential' }],
			credentialMetadata: { 'org.siros.secret_seed': { ns: SECRET } },
			decrypted: {
				credentialMetadata: { 'org.siros.secret_seed': { ns: SECRET } },
			},
		});

		const result = await flowPromise;
		expect(result.credentialMetadata).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});
});

describe('credential response secret handling', () => {
	describe('in a decrypted response', () => {
		async function answerFor(body: unknown) {
			const { transport, ws, signResponses } = await setup();
			transport.onSignRequest(async () => ({
				proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
			}));
			const proof = await generateProof(ws, signResponses, 'f1', 'm1');
			ws.simulateMessage({
				type: 'sign_request',
				flow_id: 'f1',
				message_id: 'm2',
				action: 'decrypt_credential_response',
				params: {
					jwe: await issuerEncrypt(
						proof.credential_response_encryption_jwk as JWK,
						'ECDH-ES+A256KW',
						'A128GCM',
						body,
					),
					deferred: false,
				},
			});
			await vi.waitFor(() =>
				expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
			);
			return signResponses().find((r) => r.message_id === 'm2')!;
		}

		it('answers an error with nothing the engine may use', async () => {
			const response = await answerFor({
				credentials: [{ credential: ISSUED }],
				credential_metadata: { 'org.siros.secret_seed': { ns: SECRET } },
			});

			expect(response.error).toMatch(/^LEGACY_SECRET_MEMBER/);
			expect(response).not.toHaveProperty('credential_count');
			expect(response).not.toHaveProperty('transaction_id');
			expect(JSON.stringify(response)).not.toContain(SECRET);
			expect(JSON.stringify(response)).not.toContain(ISSUED);
		});

		it('refuses to acknowledge a decrypted credential with an unsupported opening', async () => {
			const reply = await answerFor({ credentials: [{ credential: ISSUED, auxiliary_data: [SECRET] }] });
			expect(reply.error).toContain('auxiliary data');
			expect(reply.credential_count).toBeUndefined();
			expect(JSON.stringify(reply)).not.toContain(SECRET);
		});

		it('still answers an ordinary response, so the refusal is the member and nothing else', async () => {
			const response = await answerFor({
				credentials: [{ credential: ISSUED }],
				credential_metadata: { display: [{ name: 'PID' }] },
			});

			expect(response.credential_count).toBe(1);
			expect(response).not.toHaveProperty('error');
		});
	});

	describe('in a plain frame', () => {
		async function resolveWith(message: Record<string, unknown>) {
			const { transport, ws } = await setup();
			const { flowPromise, flowId } = await startIssuance(ws, transport);
			ws.simulateMessage({ flow_id: flowId, ...message });
			return flowPromise;
		}

		it('rejects auxiliary data in plain credential metadata', async () => {
			const result = await resolveWith({
				type: 'flow_complete', credentials: [{ credential: ISSUED }], credential_metadata: { auxiliary_data: [SECRET] },
			});
			expect(result.error?.code).toBe('UNSUPPORTED_AUXILIARY_DATA');
			expect(result.credentials).toBeUndefined();
		});

		it('refuses a flow_complete carrying one, returning nothing of it', async () => {
			const result = await resolveWith({
				type: 'flow_complete',
				credentials: [{ format: 'dc+sd-jwt', credential: 'plain.credential' }],
				credential_metadata: {
					display: [{ name: 'PID' }],
					'org.siros.secret_seed': { ns: SECRET },
				},
			});

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('LEGACY_SECRET_MEMBER');
			expect(result.credentials).toBeUndefined();
			expect(result.credentialMetadata).toBeUndefined();
			expect(JSON.stringify(result)).not.toContain(SECRET);
			expect(JSON.stringify(result)).not.toContain('plain.credential');
		});

		it('refuses a progress message carrying one that resolves the flow', async () => {
			const result = await resolveWith({
				type: 'progress',
				step: 'authorization_required',
				payload: {
					authorization_url: 'https://issuer.example.com/authorize',
				},
				credential_metadata: { 'org.siros.secret_seed': { ns: SECRET } },
			});

			expect(result.success).toBe(false);
			expect(result.error?.code).toBe('LEGACY_SECRET_MEMBER');
			expect(result.authorizationUrl).toBeUndefined();
		});

		it('accepts a plain frame whose metadata has no superseded member', async () => {
			const result = await resolveWith({
				type: 'flow_complete',
				credentials: [{ format: 'dc+sd-jwt', credential: 'plain.credential' }],
				credential_metadata: {
					display: [{ name: 'PID' }],
					'org.example.extension': {},
				},
			});

			expect(result.success).toBe(true);
			expect(result.credentialMetadata).toEqual({ display: [{ name: 'PID' }] });
		});
	});

	it('ignores, rather than refuses, the metadata of an ENCRYPTED completion frame: only what the wallet decrypted counts', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		const proof = await generateProof(ws, signResponses, flowId, 'm1');
		await requestDecryption(
			ws,
			signResponses,
			flowId,
			'm2',
			proof.credential_response_encryption_jwk as JWK,
		);

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt' }],
			credential_response_encrypted: true,
			credential_metadata: { 'org.siros.secret_seed': { ns: SECRET } },
		});

		const result = await flowPromise;
		expect(result.success).toBe(true);
		expect(result.credentialMetadata).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});
});

describe('a plain flow_complete after response encryption was offered', () => {
	it('is an error, not silently accepted plaintext', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await generateProof(ws, signResponses, flowId, 'm1');

		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt', credential: 'plain.credential' }],
			credential_metadata: { 'org.siros.secret_seed': { ns: SECRET } },
		});

		const result = await flowPromise;
		expect(result.success).toBe(false);
		expect(result.error?.code).toBe('CREDENTIAL_RESPONSE_NOT_ENCRYPTED');
		expect(result.credentials).toBeUndefined();
		expect(JSON.stringify(result)).not.toContain('plain.credential');
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it('drops the offered key even though the completion was refused', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const { flowPromise, flowId } = await startIssuance(ws, transport);
		await generateProof(ws, signResponses, flowId, 'm1');
		ws.simulateMessage({
			type: 'flow_complete',
			flow_id: flowId,
			credentials: [{ format: 'dc+sd-jwt', credential: 'c' }],
		});
		await flowPromise;

		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe: 'a.b.c.d.e' },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);
		expect(signResponses().find((r) => r.message_id === 'm2')!.error).toBe(
			'No response encryption key for this flow',
		);
	});
});

describe('releaseFlow (the wallet aborted or cancelled the flow locally)', () => {
	async function flowWithKey() {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const flowPromise = transport.startOID4VCIFlow({
			credentialOfferUri: 'openid-credential-offer://?x',
		});
		flowPromise.catch(() => undefined);
		await vi.waitFor(() => expect(ws.sentMessages.length).toBeGreaterThan(1));
		const flowId = JSON.parse(ws.sentMessages[1]).flow_id as string;
		const proof = await generateProof(ws, signResponses, flowId, 'm1');
		return {
			transport,
			ws,
			signResponses,
			flowId,
			jwk: proof.credential_response_encryption_jwk as JWK,
		};
	}

	it('drops the key and decrypted response of the flow in progress', async () => {
		const { transport, ws, signResponses, flowId, jwk } = await flowWithKey();

		transport.releaseFlow();

		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: {
				jwe: await issuerEncrypt(jwk, 'ECDH-ES+A256KW', 'A128GCM', {
					credentials: [{ credential: ISSUED }],
				}),
				deferred: false,
			},
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);
		const answer = signResponses().find((r) => r.message_id === 'm2')!;
		expect(answer.error).toBe('The flow was released locally');
		expect(answer).not.toHaveProperty('credential_count');
	});

	it('does nothing when no flow is in progress', async () => {
		const { transport } = await setup();

		expect(() => transport.releaseFlow()).not.toThrow();
	});
});

describe('a flow the wallet released locally stays released', () => {
	const RELEASED = 'The flow was released locally';

	async function startedFlow(
		handler = vi
			.fn()
			.mockResolvedValue({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] }),
	) {
		const ctx = await setup();
		ctx.transport.onSignRequest(handler);
		const flowPromise = ctx.transport.startOID4VCIFlow({
			credentialOfferUri: 'openid-credential-offer://?x',
		});
		flowPromise.catch(() => undefined);
		await vi.waitFor(() =>
			expect(ctx.ws.sentMessages.length).toBeGreaterThan(1),
		);
		const flowId = JSON.parse(ctx.ws.sentMessages[1]).flow_id as string;
		return { ...ctx, handler, flowId, flowPromise };
	}

	it('refuses a generate_proof that arrives after the release: no key, no handler, no proofs', async () => {
		const { transport, ws, signResponses, handler, flowId } =
			await startedFlow();

		transport.releaseFlow();
		const response = await generateProof(ws, signResponses, flowId, 'm-late');

		expect(response.error).toBe(RELEASED);
		expect(response).not.toHaveProperty('credential_response_encryption_jwk');
		expect(response).not.toHaveProperty('proofs');
		expect(handler).not.toHaveBeenCalled();
	});

	it('refuses a sign_presentation and a sign_client_auth for it too, without invoking a handler', async () => {
		const { transport, ws, signResponses, handler, flowId } =
			await startedFlow();
		transport.releaseFlow();

		for (const [id, action] of [
			['m1', 'sign_presentation'],
			['m2', 'sign_client_auth'],
		]) {
			ws.simulateMessage({
				type: 'sign_request',
				flow_id: flowId,
				message_id: id,
				action,
				params: { audience: 'a', nonce: 'n' },
			});
			await vi.waitFor(() =>
				expect(signResponses().some((r) => r.message_id === id)).toBe(true),
			);
			expect(signResponses().find((r) => r.message_id === id)!.error).toBe(
				RELEASED,
			);
		}
		expect(handler).not.toHaveBeenCalled();
	});

	it('answers an error, not success, for an operation still pending when the flow is released', async () => {
		let finish!: (value: {
			proofs: Array<{ proof_type: 'jwt'; jwt: string }>;
		}) => void;
		const { transport, ws, signResponses, flowId } = await startedFlow(
			vi.fn(
				() =>
					new Promise((resolve) => {
						finish = resolve;
					}),
			),
		);
		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm-pending',
			action: 'generate_proof',
			params: {
				audience: 'https://issuer.example.com',
				proof_types_supported: {
					jwt: { proof_signing_alg_values_supported: ['ES256'] },
				},
				credential_response_encryption: {
					alg: 'ECDH-ES+A256KW',
					enc: 'A128GCM',
				},
			},
		});
		await vi.waitFor(() => expect(finish).toBeTypeOf('function'));

		transport.releaseFlow();
		finish({ proofs: [{ proof_type: 'jwt', jwt: 'late.proof' }] });

		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm-pending')).toBe(
				true,
			),
		);
		const answer = signResponses().find((r) => r.message_id === 'm-pending')!;
		expect(answer.error).toBe(RELEASED);
		expect(answer).not.toHaveProperty('proofs');
		expect(answer).not.toHaveProperty('credential_response_encryption_jwk');
		expect(JSON.stringify(answer)).not.toContain('late.proof');
	});

	it('answers an error for a decryption still pending when the flow is released', async () => {
		const { transport, ws, signResponses, flowId } = await startedFlow();
		const proof = await generateProof(ws, signResponses, flowId, 'm1');
		const jwe = await issuerEncrypt(
			proof.credential_response_encryption_jwk as JWK,
			'ECDH-ES+A256KW',
			'A128GCM',
			{ credentials: [{ credential: ISSUED }] },
		);

		ws.simulateMessage({
			type: 'sign_request',
			flow_id: flowId,
			message_id: 'm-decrypt',
			action: 'decrypt_credential_response',
			params: { jwe, deferred: false },
		});
		transport.releaseFlow();

		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm-decrypt')).toBe(
				true,
			),
		);
		const answer = signResponses().find((r) => r.message_id === 'm-decrypt')!;
		expect(answer.error).toBe(RELEASED);
		expect(answer).not.toHaveProperty('credential_count');
	});

	it('leaves every other flow alone', async () => {
		const { transport, ws, signResponses, flowId } = await startedFlow();
		transport.releaseFlow();

		const other = await generateProof(
			ws,
			signResponses,
			`${flowId}-other`,
			'm-other',
		);

		expect(other).not.toHaveProperty('error');
		expect(other.credential_response_encryption_jwk).toMatchObject({
			kty: 'EC',
			use: 'enc',
		});
	});

	it('forgets the release once the engine has ended the flow', async () => {
		const { transport, ws, signResponses, flowId, flowPromise } =
			await startedFlow();
		transport.releaseFlow();
		ws.simulateMessage({
			type: 'flow_error',
			flow_id: flowId,
			error: { code: 'X', message: 'ended' },
		});
		await flowPromise.catch(() => undefined);

		const again = await generateProof(ws, signResponses, flowId, 'm-again');

		expect(again).not.toHaveProperty('error');
	});

	it('forgets the release when the socket closes', async () => {
		const { transport, flowId } = await startedFlow();
		transport.releaseFlow();

		sockets[0].close();
		await transport.connect();
		const ws2 = sockets[1];
		const responses2 = () =>
			ws2.sentMessages
				.map((m) => JSON.parse(m))
				.filter((m) => m.type === 'sign_response');
		const again = await generateProof(ws2, responses2, flowId, 'm-again');

		expect(again).not.toHaveProperty('error');
	});

	it('remembers at most 64 released flows, the oldest forgotten first', async () => {
		const { transport, ws, signResponses } = await setup();
		transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const internals = transport as unknown as { currentFlowId: string | null };
		for (let i = 0; i < 65; i++) {
			internals.currentFlowId = `flow-${i}`;
			transport.releaseFlow();
		}

		const oldest = await generateProof(ws, signResponses, 'flow-0', 'm-oldest');
		const newest = await generateProof(
			ws,
			signResponses,
			'flow-64',
			'm-newest',
		);

		expect(oldest).not.toHaveProperty('error');
		expect(newest.error).toBe(RELEASED);
	});
});

describe('a flow started after a release is a new flow', () => {
	async function startFlow(
		ctx: Awaited<ReturnType<typeof setup>>,
		offer: string,
	) {
		const before = ctx.ws.sentMessages.length;
		const promise = ctx.transport.startOID4VCIFlow({
			credentialOfferUri: offer,
		});
		promise.catch(() => undefined);
		await vi.waitFor(() =>
			expect(ctx.ws.sentMessages.length).toBeGreaterThan(before),
		);
		return {
			promise,
			flowId: JSON.parse(ctx.ws.sentMessages[before]).flow_id as string,
		};
	}

	it('gets a fresh flow id and signs normally, while the released flow stays refused', async () => {
		const ctx = await setup();
		const handler = vi
			.fn()
			.mockResolvedValue({ proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }] });
		ctx.transport.onSignRequest(handler);
		const first = await startFlow(ctx, 'openid-credential-offer://?first');

		ctx.transport.releaseFlow();
		const second = await startFlow(ctx, 'openid-credential-offer://?second');

		expect(second.flowId).not.toBe(first.flowId);
		const signed = await generateProof(
			ctx.ws,
			ctx.signResponses,
			second.flowId,
			'm-second',
		);
		expect(signed).not.toHaveProperty('error');
		expect(signed.proofs).toEqual([{ proof_type: 'jwt', jwt: 'proof.jwt' }]);
		const late = await generateProof(
			ctx.ws,
			ctx.signResponses,
			first.flowId,
			'm-first-late',
		);
		expect(late.error).toBe('The flow was released locally');
	});

	it('settles the released flow’s pending request with an error', async () => {
		const ctx = await setup();
		const first = await startFlow(ctx, 'openid-credential-offer://?first');

		ctx.transport.releaseFlow();

		await expect(first.promise).rejects.toThrow(
			'The flow was released locally',
		);
	});

	it('leaves the pending requests of every other flow alone', async () => {
		const ctx = await setup();
		const first = await startFlow(ctx, 'openid-credential-offer://?first');
		const unrelated = {
			resolve: vi.fn(),
			reject: vi.fn(),
			flowId: 'unrelated-flow',
			timeout: setTimeout(() => undefined, 60_000),
		};
		const internals = ctx.transport as unknown as {
			pending: Map<string, typeof unrelated>;
		};
		internals.pending.set('unrelated-flow', unrelated);

		ctx.transport.releaseFlow();

		await expect(first.promise).rejects.toThrow(
			'The flow was released locally',
		);
		expect(unrelated.reject).not.toHaveBeenCalled();
		expect(internals.pending.has('unrelated-flow')).toBe(true);
		clearTimeout(unrelated.timeout);
	});

	it('is not touched by a late terminal frame of the released flow', async () => {
		const ctx = await setup();
		ctx.transport.onSignRequest(async () => ({
			proofs: [{ proof_type: 'jwt', jwt: 'proof.jwt' }],
		}));
		const first = await startFlow(ctx, 'openid-credential-offer://?first');
		ctx.transport.releaseFlow();
		const second = await startFlow(ctx, 'openid-credential-offer://?second');
		const proof = await generateProof(
			ctx.ws,
			ctx.signResponses,
			second.flowId,
			'm-second',
		);

		ctx.ws.simulateMessage({
			type: 'flow_error',
			flow_id: first.flowId,
			error: { code: 'X', message: 'late' },
		});

		ctx.ws.simulateMessage({
			type: 'sign_request',
			flow_id: second.flowId,
			message_id: 'm-decrypt',
			action: 'decrypt_credential_response',
			params: {
				jwe: await issuerEncrypt(
					proof.credential_response_encryption_jwk as JWK,
					'ECDH-ES+A256KW',
					'A128GCM',
					{ credentials: [{ credential: ISSUED }] },
				),
				deferred: false,
			},
		});
		await vi.waitFor(() =>
			expect(
				ctx.signResponses().some((r) => r.message_id === 'm-decrypt'),
			).toBe(true),
		);
		expect(
			ctx.signResponses().find((r) => r.message_id === 'm-decrypt')!
				.credential_count,
		).toBe(1);
		// And the second flow is still the active one: a further release reaches it.
		ctx.transport.releaseFlow();
		const afterRelease = await generateProof(
			ctx.ws,
			ctx.signResponses,
			second.flowId,
			'm-after',
		);
		expect(afterRelease.error).toBe('The flow was released locally');
	});
});

describe('a refused request does not keep the key it generated', () => {
	it('drops the key when no sign handler is registered', async () => {
		const { ws, signResponses } = await setup();

		const refused = await generateProof(ws, signResponses, 'f1', 'm1');
		expect(refused.error).toBe('No sign handler available');
		expect(refused).not.toHaveProperty('credential_response_encryption_jwk');

		ws.simulateMessage({
			type: 'sign_request',
			flow_id: 'f1',
			message_id: 'm2',
			action: 'decrypt_credential_response',
			params: { jwe: 'a.b.c.d.e', deferred: false },
		});
		await vi.waitFor(() =>
			expect(signResponses().some((r) => r.message_id === 'm2')).toBe(true),
		);
		expect(signResponses().find((r) => r.message_id === 'm2')!.error).toBe(
			'No response encryption key for this flow',
		);
	});
});

// Compile-time checks (`tsc --noEmit`): a registered sign handler is never handed the transport-only decrypt action.
const handlerActionExcludesDecrypt: SignHandlerRequest['action'] =
	'generate_proof';
// @ts-expect-error the decrypt action is the transport's own and never reaches a sign handler
const decryptIsNotAHandlerAction: SignHandlerRequest['action'] =
	'decrypt_credential_response';
void [handlerActionExcludesDecrypt, decryptIsNotAHandlerAction];

/**
 * A promise a test settles by hand, to hold an operation open.
 */
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/**
 * Everything the wallet sent on a socket, parsed.
 */
function sent(ws: MockWebSocket): Array<Record<string, unknown>> {
	return ws.sentMessages.map((m) => JSON.parse(m));
}

/**
 * Wait until a flow's flow_start went out, and return the flow with its id.
 */
async function startedFlow<T>(ws: MockWebSocket, flowPromise: Promise<T>) {
	await vi.waitFor(() => expect(ws.sentMessages.length).toBeGreaterThan(1));
	return {
		flowPromise,
		flowId: JSON.parse(ws.sentMessages[1]).flow_id as string,
	};
}

async function issuerEncrypt(
	jwk: JWK,
	alg: string,
	enc: string,
	body: unknown,
): Promise<string> {
	return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(body)))
		.setProtectedHeader({ alg, enc })
		.encrypt(await importJWK(jwk, alg));
}

async function setup() {
	const transport = new OIDFlowWebSocketTransport(
		'wss://test.example.com/api/v2/wallet',
		'token',
	);
	await transport.connect();
	const ws = sockets[0];
	const signResponses = () =>
		ws.sentMessages
			.map((m) => JSON.parse(m))
			.filter((m) => m.type === 'sign_response');
	return { transport, ws, signResponses };
}

/** Start an issuance flow on a connected transport; resolves once the flow_start went out. */
async function startIssuance(
	ws: MockWebSocket,
	transport: OIDFlowWebSocketTransport,
) {
	const flowPromise = transport.startOID4VCIFlow({
		credentialOfferUri: 'openid-credential-offer://?x',
	});
	await vi.waitFor(() => expect(ws.sentMessages.length).toBeGreaterThan(1));
	return {
		flowPromise,
		flowId: JSON.parse(ws.sentMessages[1]).flow_id as string,
	};
}

/** Ask the wallet to decrypt a credential response for a flow and return the answer it sent. */
async function requestDecryption(
	ws: MockWebSocket,
	signResponses: () => Array<Record<string, unknown>>,
	flowId: string,
	messageId: string,
	jwk: JWK,
	body: unknown = { credentials: [{ credential: ISSUED }] },
	extraParams: Record<string, unknown> = {},
) {
	ws.simulateMessage({
		type: 'sign_request',
		flow_id: flowId,
		message_id: messageId,
		action: 'decrypt_credential_response',
		params: {
			jwe: await issuerEncrypt(jwk, 'ECDH-ES+A256KW', 'A128GCM', body),
			deferred: false,
			...extraParams,
		},
	});
	await vi.waitFor(() =>
		expect(signResponses().some((r) => r.message_id === messageId)).toBe(true),
	);
	return signResponses().find((r) => r.message_id === messageId)!;
}

/**
 * One configuration's encrypted issuance: its key, then its decrypt.
 */
async function issueEncrypted(
	ws: MockWebSocket,
	signResponses: () => Array<Record<string, unknown>>,
	flowId: string,
	credentialConfigurationId: string,
	body: unknown,
) {
	const params = { credential_configuration_id: credentialConfigurationId };
	const proof = await generateProof(ws, signResponses, flowId, `${credentialConfigurationId}-proof`, undefined, undefined, params);
	const answer = await requestDecryption(
		ws,
		signResponses,
		flowId,
		`${credentialConfigurationId}-decrypt`,
		proof.credential_response_encryption_jwk as JWK,
		body,
		params,
	);
	expect(answer.error).toBeUndefined();
}

function selectionAnswers(ws: MockWebSocket): Array<Record<string, unknown>> {
	return ws.sentMessages
		.map((m) => JSON.parse(m) as Record<string, unknown>)
		.filter((m) => m.type === 'flow_action' && m.action === 'select_credential');
}

/** Send generate_proof with response encryption and return the wallet's public JWK. */
async function generateProof(
	ws: MockWebSocket,
	signResponses: () => Array<Record<string, unknown>>,
	flowId: string,
	messageId: string,
	encryption: Record<string, unknown> | null = {
		alg: 'ECDH-ES+A256KW',
		enc: 'A128GCM',
	},
	proofTypes: Record<string, unknown> | null = {
		jwt: { proof_signing_alg_values_supported: ['ES256'] },
	},
	extraParams: Record<string, unknown> = {},
) {
	ws.simulateMessage({
		type: 'sign_request',
		flow_id: flowId,
		message_id: messageId,
		action: 'generate_proof',
		params: {
			audience: 'https://issuer.example.com',
			nonce: 'n',
			proof_type: 'jwt',
			...(proofTypes ? { proof_types_supported: proofTypes } : {}),
			...(encryption ? { credential_response_encryption: encryption } : {}),
			...extraParams,
		},
	});
	await vi.waitFor(() =>
		expect(signResponses().some((r) => r.message_id === messageId)).toBe(true),
	);
	return signResponses().find((r) => r.message_id === messageId)!;
}
