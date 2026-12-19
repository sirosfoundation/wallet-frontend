// AppProvider.tsx
import React, { ReactNode } from 'react';

// Import i18next and set up translations
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n';

// Contexts
import { StatusContextProvider } from './context/StatusContextProvider';
import { SessionContextProvider } from './context/SessionContextProvider';
import { AuthTokensContextProvider } from './context/AuthTokensContextProvider';
import { PrivateDataContextProvider } from './context/PrivateDataContextProvider';
import { CredentialsContextProvider } from './context/CredentialsContextProvider';
import { OpenID4VPContextProvider } from './context/OpenID4VPContextProvider';
import { AppSettingsProvider } from './context/AppSettingsProvider';
import { NotificationProvider } from './context/NotificationProvider';
import { OIDFlowTransportProvider } from './context/OIDFlowTransportContext';
import { WebSocketSignHandlerProvider } from './context/WebSocketSignHandlerProvider';
import { ErrorDialogContextProvider } from './context/ErrorDialogContextProvider';
import { TxCodeInputProvider } from './context/TxCodeInputContext';
import { WalletCompanionProvider } from './context/WalletCompanionContext';
import { WscdManagerClientContextProvider } from './context/WscdManagerClientContextProvider';
import { ActiveTabProvider } from './hocs/ActiveTabProvider';


type RootProviderProps = {
	children: ReactNode;
};

const AppProvider: React.FC<RootProviderProps> = ({ children }) => {
	return (
		<I18nextProvider i18n={i18n}>
			<ErrorDialogContextProvider>
				<StatusContextProvider>
					<AppSettingsProvider>
						<ActiveTabProvider>
							<AuthTokensContextProvider>
								<PrivateDataContextProvider>
									<SessionContextProvider>
										<CredentialsContextProvider>
											<WscdManagerClientContextProvider>
												<OIDFlowTransportProvider>
													<WebSocketSignHandlerProvider>
														<OpenID4VPContextProvider>
															<TxCodeInputProvider>
																<NotificationProvider>
																	<WalletCompanionProvider>
																		{children}
																	</WalletCompanionProvider>
																</NotificationProvider>
															</TxCodeInputProvider>
														</OpenID4VPContextProvider>
													</WebSocketSignHandlerProvider>
												</OIDFlowTransportProvider>
											</WscdManagerClientContextProvider>
										</CredentialsContextProvider>
									</SessionContextProvider>
								</PrivateDataContextProvider>
							</AuthTokensContextProvider>
						</ActiveTabProvider>
					</AppSettingsProvider>
				</StatusContextProvider>
			</ErrorDialogContextProvider>
		</I18nextProvider>
	);
};

export default AppProvider;
