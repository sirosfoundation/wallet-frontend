// AppProvider.tsx
import React, { ReactNode } from 'react';

// Import i18next and set up translations
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n';

// Contexts
import { StatusContextProvider } from './context/StatusContextProvider';
import { SessionContextProvider } from './context/SessionContextProvider';
import { CredentialsContextProvider } from './context/CredentialsContextProvider';
import { WalletCoreContextProvider } from './context/WalletCoreContextProvider';
import type { PresentationCapabilities } from './lib/wallet-core/WalletCore';
import { AppSettingsProvider } from './context/AppSettingsProvider';
import { NotificationProvider } from './context/NotificationProvider';
import { OIDFlowTransportProvider } from './context/OIDFlowTransportContext';
import { WebSocketSignHandlerProvider } from './context/WebSocketSignHandlerProvider';
import { ErrorDialogContextProvider } from './context/ErrorDialogContextProvider';
import { TxCodeInputProvider } from './context/TxCodeInputContext';
import { WalletCompanionProvider } from './context/WalletCompanionContext';
import { WscdManagerClientContextProvider } from './context/WscdManagerClientContextProvider';
import { ActiveTabProvider } from './hocs/ActiveTabProvider';


type RootProviderProps = PresentationCapabilities & { children: ReactNode };

const AppProvider: React.FC<RootProviderProps> = ({ children, ...capabilities }) => {
	return (
		<I18nextProvider i18n={i18n}>
			<ErrorDialogContextProvider>
				<StatusContextProvider>
					<AppSettingsProvider>
						<ActiveTabProvider>
							<SessionContextProvider>
								<CredentialsContextProvider>
									<WscdManagerClientContextProvider>
										<OIDFlowTransportProvider>
											<WebSocketSignHandlerProvider>
												<WalletCoreContextProvider {...capabilities}>
													<TxCodeInputProvider>
														<NotificationProvider>
															<WalletCompanionProvider>
																{children}
															</WalletCompanionProvider>
														</NotificationProvider>
													</TxCodeInputProvider>
												</WalletCoreContextProvider>
											</WebSocketSignHandlerProvider>
										</OIDFlowTransportProvider>
									</WscdManagerClientContextProvider>
								</CredentialsContextProvider>
							</SessionContextProvider>
						</ActiveTabProvider>
					</AppSettingsProvider>
				</StatusContextProvider>
			</ErrorDialogContextProvider>
		</I18nextProvider>
	);
};

export default AppProvider;
